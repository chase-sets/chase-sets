import { randomUUID } from "node:crypto";
import { assertSqlIdentifier } from "./sql-identifier";
import type { PgQueryable } from "./types";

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
}>;

export type RowLease = Readonly<{
  /** Throws `RowLeaseLostError` once another holder may own the key: renewal was refused or its expiry passed. */
  throwIfLost: () => void;
}>;

export type RowLeaseAttempt<T> = Readonly<{ acquired: true; value: T }> | Readonly<{ acquired: false }>;

export class RowLeaseLostError extends Error {
  constructor(table: string) {
    super(`Row lease in ${table} was lost before its work finished.`);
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

type LeaseSettings = Readonly<{ table: string; key: string; ttlMs: number; renewIntervalMs: number }>;
type HeldLease = Readonly<{ holderId: string; confirmedUntil: number }>;

function leaseSettings(options: RowLeaseOptions): LeaseSettings {
  assertPositiveInteger(options.ttlMs, "ttlMs");
  const renewIntervalMs = options.renewIntervalMs ?? Math.max(1, Math.floor(options.ttlMs / 3));
  assertPositiveInteger(renewIntervalMs, "renewIntervalMs");
  if (renewIntervalMs >= options.ttlMs) throw new Error("Row lease renewIntervalMs must be shorter than ttlMs.");
  if (options.key.length === 0) throw new Error("Row lease key must not be empty.");
  return { table: assertSqlIdentifier(options.table), key: options.key, ttlMs: options.ttlMs, renewIntervalMs };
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
  return result.rows[0]?.holder_id === holderId ? { holderId, confirmedUntil: startedAt + settings.ttlMs } : null;
}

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
  const renew = async () => {
    const startedAt = performance.now();
    try {
      const result = await db.query(
        `UPDATE ${settings.table}
         SET expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond'
         WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()
         RETURNING holder_id`,
        [settings.key, held.holderId, settings.ttlMs],
      );
      if (result.rows.length === 1) confirmedUntil = startedAt + settings.ttlMs;
      else lost = true;
    } catch {
      // A failed renewal keeps the last confirmed expiry; throwIfLost reports the loss once that passes.
    }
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
  const release = () =>
    db.query(`DELETE FROM ${settings.table} WHERE lease_key = $1 AND holder_id = $2`, [settings.key, held.holderId]);
  const lease: RowLease = {
    throwIfLost: () => {
      if (lost || performance.now() >= confirmedUntil) {
        lost = true;
        throw new RowLeaseLostError(settings.table);
      }
    },
  };

  schedule();
  let value: T;
  try {
    value = await work(lease);
  } catch (error) {
    await stop();
    // An unreleased lease expires after ttlMs; the work's error stays the reported failure.
    await release().catch(() => undefined);
    throw error;
  }
  await stop();
  await release();
  return value;
}
