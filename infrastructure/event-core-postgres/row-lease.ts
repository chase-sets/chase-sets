import { randomUUID } from "node:crypto";
import { assertSqlIdentifier } from "./sql-identifier";
import { withPgTransaction, type PgPoolClient, type PgQueryable, type PgTransactionalPool } from "./types";

// Row leases exclude concurrent holders across processes for work that cannot run inside one transaction (it
// commits intermediate writes or waits on remote calls). Each lease statement is a single autocommit statement,
// so a lease is correct on a PgBouncer transaction pool of any size and holds no connection between statements,
// unlike a session advisory lock, which stays on whichever server backend took it.

export type RowLeaseOptions = Readonly<{
  /** A context-owned table created by `rowLeaseTableSql`. */
  table: string;
  key: string;
  ttlMs: number;
  /** How often the holder extends the lease; defaults to a third of `ttlMs`. */
  renewIntervalMs?: number;
  /**
   * The key an earlier release passed to `hashtextextended(key, 0)` for a session advisory lock on the same work.
   * Fenced transactions also try it shared and transaction-scoped and refuse when it is visibly held exclusively.
   * This is best effort, not exclusion: on a PgBouncer transaction pool the try runs on whichever backend the
   * transaction gets, so it cannot see a session lock taken on the same backend, and an old worker can take the
   * session lock between two fenced commits. Callers must keep the guarded effects idempotent for the overlap of one
   * rollout or rollback.
   */
  legacySessionLockKey?: string;
}>;

export type RowLease = Readonly<{
  /** Throws `RowLeaseLostError` once another holder may own the key: renewal was refused or its expiry passed. */
  throwIfLost: () => void;
  /**
   * Renews the lease on the server now and throws `RowLeaseLostError` unless this holder still owns it and the
   * renewal's response arrived before the expiry it set, measured from when the renewal was sent. Call it
   * immediately before each effect outside the database, such as a provider or Marketplace call.
   */
  confirm: () => Promise<void>;
  /**
   * Inside an open transaction, locks this holder's live lease row FOR SHARE, so no other holder can take the lease
   * over until the transaction ends, and throws `RowLeaseLostError` when this holder no longer owns it or the legacy
   * session lock key is visibly held (see `legacySessionLockKey`). The caller must then roll the transaction back.
   */
  fenceInTransaction: (client: PgQueryable) => Promise<void>;
  /**
   * A pool whose transactions are fenced immediately before COMMIT, after their writes and isolation settings, and
   * whose single statements each run as one fenced transaction, except a narrow set of plain SELECTs. A refused
   * fence rolls the transaction back.
   */
  fencedPool: (pool: PgTransactionalPool) => PgTransactionalPool;
}>;

export type RowLeaseAttempt<T> = Readonly<{ acquired: true; value: T }> | Readonly<{ acquired: false }>;

export class RowLeaseLostError extends Error {
  constructor(table: string, reason = "was lost before its work finished") {
    super(`Row lease in ${table} ${reason}.`);
    this.name = "RowLeaseLostError";
  }
}

export function rowLeaseTableSql(table: string): string {
  return `CREATE TABLE IF NOT EXISTS ${assertSqlIdentifier(table)} (
  lease_key text PRIMARY KEY,
  holder_id text NOT NULL,
  expires_at timestamptz NOT NULL
)`;
}

/** Runs `work` while holding the lease, or returns `{ acquired: false }` at once when another holder has it. */
export async function tryWithRowLease<T>(
  db: PgQueryable,
  options: RowLeaseOptions,
  work: (lease: RowLease) => Promise<T>,
): Promise<RowLeaseAttempt<T>> {
  const settings = leaseSettings(options);
  const held = await acquire(db, settings);
  if (!held) return { acquired: false };
  return { acquired: true, value: await hold(db, settings, held, work) };
}

/** Waits, polling every `pollIntervalMs`, until the lease is free, then runs `work` while holding it. */
export async function withRowLease<T>(
  db: PgQueryable,
  options: RowLeaseOptions & Readonly<{ pollIntervalMs: number }>,
  work: (lease: RowLease) => Promise<T>,
): Promise<T> {
  const settings = leaseSettings(options);
  assertPositiveInteger(options.pollIntervalMs, "pollIntervalMs");
  for (;;) {
    const held = await acquire(db, settings);
    if (held) return hold(db, settings, held, work);
    await new Promise<void>((resolve) => setTimeout(resolve, options.pollIntervalMs));
  }
}

type LeaseSettings = Readonly<{
  table: string;
  key: string;
  ttlMs: number;
  renewIntervalMs: number;
  legacySessionLockKey: string | undefined;
}>;
type HeldLease = Readonly<{ holderId: string; confirmedUntil: number }>;

function leaseSettings(options: RowLeaseOptions): LeaseSettings {
  assertPositiveInteger(options.ttlMs, "ttlMs");
  const renewIntervalMs = options.renewIntervalMs ?? Math.max(1, Math.floor(options.ttlMs / 3));
  assertPositiveInteger(renewIntervalMs, "renewIntervalMs");
  if (renewIntervalMs >= options.ttlMs) throw new Error("Row lease renewIntervalMs must be shorter than ttlMs.");
  if (options.key.length === 0) throw new Error("Row lease key must not be empty.");
  if (options.legacySessionLockKey !== undefined && options.legacySessionLockKey.length === 0)
    throw new Error("Row lease legacySessionLockKey must not be empty.");
  return {
    table: assertSqlIdentifier(options.table),
    key: options.key,
    ttlMs: options.ttlMs,
    renewIntervalMs,
    legacySessionLockKey: options.legacySessionLockKey,
  };
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Row lease ${name} must be a positive integer.`);
}

async function acquire(db: PgQueryable, settings: LeaseSettings): Promise<HeldLease | null> {
  const holderId = randomUUID();
  // The local deadline starts before the statement, so it never outlives the expiry Postgres records.
  const startedAt = performance.now();
  // The same statement sweeps other keys' leases that expired long ago, such as those of crashed holders.
  const result = await db.query<{ holder_id: string }>(
    `WITH swept AS (
       DELETE FROM ${settings.table}
       WHERE lease_key <> $1 AND expires_at <= clock_timestamp() - interval '1 hour'
     )
     INSERT INTO ${settings.table} AS lease (lease_key, holder_id, expires_at)
     VALUES ($1, $2, clock_timestamp() + $3::double precision * interval '1 millisecond')
     ON CONFLICT (lease_key) DO UPDATE SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp()
     RETURNING holder_id`,
    [settings.key, holderId, settings.ttlMs],
  );
  if (result.rows[0]?.holder_id !== holderId) return null;
  const confirmedUntil = startedAt + settings.ttlMs;
  if (performance.now() >= confirmedUntil) {
    // Acquisition outlasted the lease itself, so another holder may already have taken it over; never run the work.
    await release(db, settings, holderId).catch(() => undefined);
    return null;
  }
  return { holderId, confirmedUntil };
}

function release(db: PgQueryable, settings: LeaseSettings, holderId: string) {
  return db.query(`DELETE FROM ${settings.table} WHERE lease_key = $1 AND holder_id = $2`, [settings.key, holderId]);
}

const transactionCommit = /^\s*(?:commit|end)\s*(?:work|transaction)?\s*;?\s*$/i;
// Only a narrow allowlist of plain SELECTs skips the fence, so a misclassification can only add a fence. A plain
// SELECT starts with SELECT or WITH, is one statement, has no comment, names no data change, INTO or row lock, and
// calls no function: each parenthesis must follow nothing, an operator or a SQL keyword, so even a harmless function
// call, a function that writes, nextval or a pg_ server function is fenced. Postgres accepts a comment between a
// function name and its parenthesis, and a comment marker may sit in a string literal, so any marker fences.
const readStart = /^\s*(?:select|with)\b/i;
const notPlainRead = /;|--|\/\*|\b(?:insert|update|delete|merge|truncate|into|share)\b/i;
// What precedes each parenthesis back to whitespace, a parenthesis or a comma (a bare, qualified, quoted or non-ASCII
// name, or an operator), and the word that opens it, read ahead without consuming it.
const tokenBeforeParenthesis = /([^\s(),]*)\s*\((?=\s*(\w*))/g;
const operator = /^[-+*/<>=~!@#%^&|`?]+$/;
const keywordsBeforeParenthesis = new Set([
  "all",
  "and",
  "any",
  "as",
  "exists",
  "from",
  "in",
  "lateral",
  "not",
  "on",
  "or",
  "select",
  "using",
  "values",
  "where",
]);
// Postgres also accepts these as function names, so they count as keywords only when a subquery follows.
const keywordsBeforeSubquery = new Set(["join", "materialized"]);
const subqueryStart = new Set(["select", "with", "values"]);
const isPlainRead = (sql: string) =>
  readStart.test(sql) &&
  !notPlainRead.test(sql) &&
  [...sql.matchAll(tokenBeforeParenthesis)].every(([, token = "", opening = ""]) => {
    const word = token.toLowerCase();
    return (
      word === "" ||
      operator.test(word) ||
      keywordsBeforeParenthesis.has(word) ||
      (keywordsBeforeSubquery.has(word) && subqueryStart.has(opening.toLowerCase()))
    );
  });

async function hold<T>(
  db: PgQueryable,
  settings: LeaseSettings,
  held: HeldLease,
  work: (lease: RowLease) => Promise<T>,
): Promise<T> {
  let confirmedUntil = held.confirmedUntil;
  let lost = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let renewal: Promise<void> | undefined;
  const lostError = () => {
    lost = true;
    return new RowLeaseLostError(settings.table);
  };
  const extend = async () => {
    const startedAt = performance.now();
    const result = await db.query(
      `UPDATE ${settings.table}
       SET expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond'
       WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()
       RETURNING holder_id`,
      [settings.key, held.holderId, settings.ttlMs],
    );
    if (result.rows.length !== 1) throw lostError();
    confirmedUntil = Math.max(confirmedUntil, startedAt + settings.ttlMs);
  };
  const renew = async () => {
    try {
      await extend();
    } catch {
      // A refused renewal marks the lease lost. A failed one keeps the last confirmed expiry, and throwIfLost
      // reports the loss once that passes.
    }
  };
  const throwIfLost = () => {
    if (lost || performance.now() >= confirmedUntil) throw lostError();
  };
  const fence = async (client: PgQueryable) => {
    throwIfLost();
    const owned = await client.query(
      `SELECT 1 FROM ${settings.table}
       WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()
       FOR SHARE`,
      [settings.key, held.holderId],
    );
    if (owned.rows.length !== 1) throw lostError();
    if (settings.legacySessionLockKey === undefined) return;
    // Never waits: a wait here could hold this transaction's row locks against the legacy holder's own work. Shared,
    // so it conflicts with the previous release's exclusive session lock but not with this holder's concurrent
    // fenced transactions, such as parallel reads that the fence does not classify as plain.
    const legacyLock = await client.query<{ free: boolean }>(
      "SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1, 0)) AS free",
      [settings.legacySessionLockKey],
    );
    if (legacyLock.rows[0]?.free !== true)
      throw new RowLeaseLostError(settings.table, "is contended by a session advisory lock holder");
  };
  const fencedPool = (pool: PgTransactionalPool): PgTransactionalPool => {
    const fenced: PgTransactionalPool = {
      query: (async (sql: string, values?: readonly unknown[]) => {
        if (isPlainRead(sql)) return pool.query(sql, values);
        return withPgTransaction(fenced, (client) => client.query(sql, values));
      }) as PgQueryable["query"],
      async connect(): Promise<PgPoolClient> {
        const client = await pool.connect();
        return {
          release: (error?: unknown) => client.release(error),
          query: (async (sql: string, values?: readonly unknown[]) => {
            // Fencing just before COMMIT keeps BEGIN's isolation settings first and leaves no window between the
            // ownership check and the commit for a takeover.
            if (transactionCommit.test(sql)) await fence(client);
            return client.query(sql, values);
          }) as PgQueryable["query"],
        };
      },
      ...(pool.idleInTransactionSessionTimeoutMillis === undefined
        ? {}
        : { idleInTransactionSessionTimeoutMillis: pool.idleInTransactionSessionTimeoutMillis }),
    };
    return fenced;
  };
  const schedule = () => {
    timer = setTimeout(() => {
      renewal = renew().finally(() => {
        renewal = undefined;
        if (!stopped && !lost) schedule();
      });
    }, settings.renewIntervalMs);
    timer.unref?.();
  };
  const stop = async () => {
    stopped = true;
    clearTimeout(timer);
    await renewal;
  };
  const lease: RowLease = {
    throwIfLost,
    confirm: async () => {
      throwIfLost();
      await extend();
      // extend() dates the expiry from before the UPDATE was sent, so a response or resume delayed past it fails here
      // instead of letting a stale holder start a remote effect after another holder took the lease over.
      throwIfLost();
    },
    fenceInTransaction: fence,
    fencedPool,
  };

  schedule();
  let value: T;
  try {
    value = await work(lease);
  } catch (error) {
    await stop();
    // An unreleased lease expires after ttlMs; the work's error stays the reported failure.
    await release(db, settings, held.holderId).catch(() => undefined);
    throw error;
  }
  await stop();
  await release(db, settings, held.holderId);
  return value;
}
