import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Test-time guard against a same-pool checkout inside an open transaction on that pool. A context's PgBouncer
 * transaction pool usually has one server connection, so such a checkout waits on the backend the transaction
 * holds until PgBouncer drops it. The shared Vitest config sets this variable; runtime code never does.
 */
export const SAME_POOL_REENTRY_GUARD_ENV = "CHASE_SETS_PG_SAME_POOL_REENTRY_GUARD";
/** Where recorded violations live, so the Vitest setup file can read them without sharing a module instance. */
export const SAME_POOL_REENTRY_VIOLATIONS_KEY = Symbol.for("chase-sets.same-pool-reentry-violations");

export type SamePoolReentryAllowance = Readonly<{
  /** A repository-relative source path that appears in the stack of the second checkout. */
  path: string;
  reason: string;
  /** The issue that tracks fixing or formally accepting the path. */
  issue: string;
}>;

const reentryIssue = "https://github.com/chase-sets/chase-sets/issues/12536";

/**
 * Accepted same-pool checkouts. Each entry names a stack frame of the second checkout and why it is accepted.
 * Remove an entry when its path is fixed; new cases fail instead of joining this list.
 */
export const samePoolReentryAllowances: readonly SamePoolReentryAllowance[] = [
  {
    path: "bounded-contexts/channels/features/outbound-sync/api/runtime.ts",
    reason:
      "Connector reports settle claimed outcomes in a second Channels transaction while the connector authority " +
      "transaction is open (item 1). Remove when the Channels fix lands.",
    issue: reentryIssue,
  },
  {
    path: "bounded-contexts/channels/index.ts",
    reason:
      "Outbound hold reads route through the original Channels pool into reconciliation health, connection health and " +
      "the connector policy while a claim, CSV sync or live export transaction is open (item 2). Remove when the " +
      "Channels fix lands.",
    issue: reentryIssue,
  },
  {
    path: "bounded-contexts/marketplace/features/listings/api/inventory-draft-consumer.ts",
    reason:
      "Inventory draft delivery reads the listing evidence policy and event store heads through the Marketplace pool " +
      "inside its owner predicate transaction. Contention only at Marketplace's pool size; to be fixed or accepted.",
    issue: reentryIssue,
  },
];

type GuardedPool = object;
type OpenTransaction = { readonly pool: GuardedPool; open: boolean };

const clientPools = new WeakMap<object, GuardedPool>();
const openTransactions = new AsyncLocalStorage<readonly OpenTransaction[] | "unguarded">();

export function samePoolReentryGuardEnabled(env: Readonly<Record<string, string | undefined>> = process.env) {
  return env[SAME_POOL_REENTRY_GUARD_ENV] === "1";
}

type ConnectCallback = (error: Error | undefined, client?: object, done?: unknown) => void;
type GuardablePool = { connect: (callback?: ConnectCallback) => Promise<object> | void };

/** Makes `pool` record a checkout made while a guarded transaction on the same pool is open in this async context. */
export function guardSamePoolReentry(pool: GuardablePool): void {
  const connect = pool.connect.bind(pool);
  // pg-pool's query() checks out through this.connect, so this covers both entry points.
  pool.connect = (callback?: ConnectCallback) => {
    recordSamePoolReentry(pool);
    if (!callback)
      return (connect() as Promise<object>).then((client) => {
        clientPools.set(client, pool);
        return client;
      });
    return connect((error, client, done) => {
      if (client) clientPools.set(client, pool);
      callback(error, client, done);
    });
  };
}

/** For an adapter that wraps a checked-out client, so transactions opened through the adapter stay guarded. */
export function adoptSamePoolClient(adapter: object, client: object): void {
  const pool = clientPools.get(client);
  if (pool) clientPools.set(adapter, pool);
}

/** Runs `work` as the body of a transaction on `client`. Untracked clients (savepoint adapters, mocks) run as is. */
export async function runInGuardedTransaction<T>(client: object, work: () => Promise<T>): Promise<T> {
  const pool = clientPools.get(client);
  const open = openTransactions.getStore();
  if (!pool || open === "unguarded") return work();
  const transaction: OpenTransaction = { pool, open: true };
  try {
    return await openTransactions.run([...(open ?? []), transaction], work);
  } finally {
    // Work started inside the transaction may outlive it; later checkouts from it are not reentries.
    transaction.open = false;
  }
}

/**
 * Runs projection transaction work unguarded. Production builds projection handlers over a projection-aware pool that
 * routes their queries and nested transactions to the projection's client, but many tests build them over the raw
 * pool, where the same code would read as a reentry. Escapes from a projection transaction to its own pool go
 * through `deferUntilBackendReleased` instead.
 */
export function runOutsideSamePoolGuard<T>(work: () => Promise<T>): Promise<T> {
  return openTransactions.run("unguarded", work);
}

function recordSamePoolReentry(pool: GuardedPool): void {
  const open = openTransactions.getStore();
  if (open === undefined || open === "unguarded") return;
  if (!open.some((transaction) => transaction.open && transaction.pool === pool)) return;
  const stack = captureStack();
  if (samePoolReentryAllowances.some((allowance) => stack.includes(allowance.path))) return;
  const store = globalThis as typeof globalThis & { [SAME_POOL_REENTRY_VIOLATIONS_KEY]?: string[] };
  (store[SAME_POOL_REENTRY_VIOLATIONS_KEY] ??= []).push(stack);
}

function captureStack(): string {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  try {
    return (new Error("Same-pool checkout while a transaction on that pool is open").stack ?? "").replaceAll("\\", "/");
  } finally {
    Error.stackTraceLimit = limit;
  }
}
