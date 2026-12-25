import { runInGuardedTransaction, samePoolReentryGuardActive } from "./same-pool-reentry-guard";

export type PgQueryResult<Row> = Readonly<{
  rows: Row[];
  rowCount?: number | null;
}>;

export interface PgQueryFunction {
  <Row = Record<string, unknown>>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>>;
  (text: string, values?: readonly unknown[]): Promise<PgQueryResult<Record<string, unknown>>>;
}

export type PgQueryable = Readonly<{
  query: PgQueryFunction;
}>;

export type PgPoolClient = PgQueryable &
  Readonly<{
    release: (error?: unknown) => void;
  }>;

export type PgTransactionalPool = PgQueryable &
  Readonly<{
    connect: () => Promise<PgPoolClient>;
    /** The real pool behind a transaction-scoped adapter whose COMMIT only releases a savepoint. */
    independentConnectionPool?: PgTransactionalPool;
    /**
     * Offered by a transaction-scoped adapter. Work that needs its own backend from the pool whose backend the
     * enclosing transaction already holds cannot run inside it on a size-1 transaction pool. Returns true when the
     * enclosing transaction accepts the work: it runs the work after ending and releasing that backend, then retries
     * once per distinct `key`. `retrying` tells the work whether that retry follows. Returns false when nothing can
     * accept it.
     */
    deferUntilBackendReleased?: (key: string, work: (retrying: boolean) => Promise<void>) => boolean;
    /**
     * Offered by a transaction-scoped adapter for work that may be lost but must never affect the transaction. Inside
     * one, returns true and runs the latest `work` per `key` once the transaction has committed and released its
     * backend; nobody waits for it. A rollback, also to a savepoint, drops it. Returns false outside a transaction.
     */
    runAfterCommit?: (key: string, work: () => Promise<void>) => boolean;
    idleInTransactionSessionTimeoutMillis?: number;
  }>;

export const POSTGRES_RETRYABLE_TRANSIENT_CODES = new Set(["40001", "40P01", "55P03", "57014"]);

const transactionBegin = {
  "read committed": "BEGIN ISOLATION LEVEL READ COMMITTED",
  "repeatable read": "BEGIN ISOLATION LEVEL REPEATABLE READ",
  serializable: "BEGIN ISOLATION LEVEL SERIALIZABLE",
} as const;

export async function withPgTransaction<T>(
  pool: Omit<PgTransactionalPool, "query"> & Partial<PgQueryable>,
  work: (client: PgPoolClient) => Promise<T>,
  options: Readonly<{
    isolationLevel?: keyof typeof transactionBegin;
    afterCommit?: (client: PgPoolClient, result: T) => Promise<void>;
  }> = {},
): Promise<T> {
  const client: PgPoolClient = await pool.connect();
  let committed = false;
  let releaseError: unknown;

  try {
    await client.query(options.isolationLevel ? transactionBegin[options.isolationLevel] : "BEGIN");
    if (isPositiveFiniteNumber(pool.idleInTransactionSessionTimeoutMillis)) {
      const timeout = `${Math.ceil(pool.idleInTransactionSessionTimeoutMillis)}ms`;
      if (options.isolationLevel) {
        // Unlike SELECT set_config, SET LOCAL does not take a snapshot before work can lock its sources.
        await client.query(`SET LOCAL idle_in_transaction_session_timeout = '${timeout}'`);
      } else {
        await client.query("SELECT set_config('idle_in_transaction_session_timeout', $1, true)", [timeout]);
      }
    }
    const result = samePoolReentryGuardActive
      ? await runInGuardedTransaction(client, () => work(client))
      : await work(client);
    await client.query("COMMIT");
    committed = true;
    await options.afterCommit?.(client, result);
    return result;
  } catch (error) {
    if (!committed) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        releaseError = rollbackError;
      }
    }
    if (releaseError === undefined && isPgConnectionLevelError(error)) {
      releaseError = error;
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

function isPositiveFiniteNumber(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

export function isPgConnectionLevelError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const candidate = error as Readonly<{
    code?: unknown;
    message?: unknown;
  }>;
  const code = typeof candidate.code === "string" ? candidate.code.toUpperCase() : "";
  if (
    code === "ECONNRESET" ||
    code === "ECONNREFUSED" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    code === "ENOTFOUND" ||
    code === "08000" ||
    code === "08001" ||
    code === "08003" ||
    code === "08004" ||
    code === "08006" ||
    code === "08007" ||
    code === "08P01" ||
    code === "57P01" ||
    code === "57P02" ||
    code === "57P03"
  ) {
    return true;
  }

  if (typeof candidate.message !== "string") {
    return false;
  }

  const message = candidate.message.toLowerCase();
  return (
    message.includes("connection terminated") ||
    message.includes("connection ended unexpectedly") ||
    message.includes("client has encountered a connection error") ||
    message.includes("connection is not queryable") ||
    message.includes("terminating connection")
  );
}

export function isPgRetryableTransientError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const candidate = error as Readonly<{ code?: unknown }>;
  const code = typeof candidate.code === "string" ? candidate.code.toUpperCase() : "";
  return POSTGRES_RETRYABLE_TRANSIENT_CODES.has(code) || isPgConnectionLevelError(error);
}
