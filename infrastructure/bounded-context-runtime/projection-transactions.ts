import { AsyncLocalStorage } from "node:async_hooks";
import {
  createProjectionTransactionBudgetExceededError,
  createTransientProjectionError,
  type ProjectionRunContext,
} from "@chase-sets/event-core/projector";
import { recordEventStoreAppendAdvisoryLockHold } from "@chase-sets/observability";
import {
  assertPgCommitted,
  EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY,
  isPgConnectionLevelError,
  type PgPoolClient,
  type PgQueryFunction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  runInGuardedTransaction,
  samePoolReentryGuardActive,
} from "@chase-sets/event-core-postgres/same-pool-reentry-guard";

const projectionDbContext = new AsyncLocalStorage<PgQueryable>();
// Production builds handlers over a projection-aware facade but opens the transaction on its raw pool.
// Fixtures built only on a raw pool do not have this routing. Do not mask any enclosing transaction there.
const projectionPools = samePoolReentryGuardActive ? new WeakSet<PgTransactionalPool>() : undefined;
type BackendReleaseWork = Readonly<{ key: string; run: (retrying: boolean) => Promise<void> }>;
const projectionBackendReleaseWork = new AsyncLocalStorage<BackendReleaseWork[]>();
/** Keyed by the open transaction's own client, so work can only follow the COMMIT of the transaction it ran in. */
const projectionAfterCommitWork = new WeakMap<PgQueryable, Map<string, () => Promise<void>>>();
// Each distinct key gets one retry, so the bound grows with the distinct conflicts a projection meets. A key first
// met after the budget is spent is still settled, then the projection fails as transient so its runner re-enters.
export const MAX_PROJECTION_BACKEND_RELEASE_RETRIES = 64;

const DEFAULT_PROJECTION_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS = 15_000;
const DEFAULT_PROJECTION_TRANSACTION_TIMEOUT_MS = 30_000;
const MAX_STATEMENT_TIMEOUT_MS = 2_147_483_647;
const IN_FAILED_SQL_TRANSACTION = "25P02";
let nestedProjectionTransactionSequence = 0;

export type ProjectionTransactionTelemetry = Readonly<{
  handlerKind?: string;
  targetContextName?: string;
  sourceContextName?: string;
  projectionName?: string;
  subscriptionName?: string;
}>;

export type ProjectionTransactionControl = Readonly<{
  abortSignal?: AbortSignal;
}>;

export function createProjectionAwarePool<TPool extends PgTransactionalPool>(pool: TPool): TPool {
  const facade = new Proxy(pool, {
    get(target, property, receiver) {
      if (property === "independentConnectionPool") return target.independentConnectionPool ?? target;
      if (property === "deferUntilBackendReleased") {
        return (key: string, run: BackendReleaseWork["run"]) => {
          const pending = projectionDbContext.getStore() && projectionBackendReleaseWork.getStore();
          if (!pending) return false;
          pending.push({ key, run });
          return true;
        };
      }
      if (property === "runAfterCommit") {
        return (key: string, run: () => Promise<void>) => {
          const scopedDb = projectionDbContext.getStore();
          if (!scopedDb) return false;
          // A transaction opened elsewhere cannot say when it commits, so its work is dropped.
          projectionAfterCommitWork.get(scopedDb)?.set(key, run);
          return true;
        };
      }
      if (property === "query") {
        return <Row = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
          const scopedDb = projectionDbContext.getStore();
          return (scopedDb ?? target).query<Row>(text, values);
        };
      }
      if (property === "connect") {
        return async () => {
          const scopedDb = projectionDbContext.getStore();
          return scopedDb ? createNestedProjectionClient(scopedDb) : target.connect();
        };
      }

      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as TPool;
  projectionPools?.add(pool);
  projectionPools?.add(facade);
  return facade;
}

export function runInProjectionDbContext<T>(db: PgQueryable, work: () => T): T {
  return projectionDbContext.run(db, work);
}

/**
 * Work deferred through a projection-aware pool's `deferUntilBackendReleased` runs after this transaction ends and
 * releases its backend. If the transaction rolled back, it runs again once for each deferred key it has not already
 * retried, so a projection that writes several items can settle each item's conflict in turn. A key met again after
 * its retry rethrows the original error; a new key met after the retry budget is spent is settled and then surfaces
 * as a transient projection error, so the runner re-enters with the settled keys already durable.
 */
export async function withProjectionTransaction<T>(
  pool: PgTransactionalPool,
  context: ProjectionRunContext | undefined,
  work: (client: PgQueryable) => Promise<T>,
  telemetry: ProjectionTransactionTelemetry = {},
  control: ProjectionTransactionControl = {},
): Promise<T> {
  const retried = new Set<string>();
  for (;;) {
    const deferred: BackendReleaseWork[] = [];
    let result: T;
    try {
      result = await projectionBackendReleaseWork.run(deferred, () =>
        runProjectionTransaction(pool, context, work, telemetry, control),
      );
    } catch (error) {
      if (!deferred.length || control.abortSignal?.aborted) throw error;
      let retrying = false;
      let unseenBeyondBudget = false;
      for (const release of deferred) {
        const unseen = !retried.has(release.key);
        if (unseen && retried.size < MAX_PROJECTION_BACKEND_RELEASE_RETRIES) {
          retried.add(release.key);
          retrying = true;
        } else if (unseen) {
          unseenBeyondBudget = true;
        }
        await release.run(unseen);
      }
      if (retrying) continue;
      if (unseenBeyondBudget) {
        throw createTransientProjectionError(
          `Projection met more than ${MAX_PROJECTION_BACKEND_RELEASE_RETRIES} distinct deferred settlements; retrying.`,
          { cause: error },
        );
      }
      throw error;
    }
    for (const release of deferred) await release.run(false);
    return result;
  }
}

async function runProjectionTransaction<T>(
  pool: PgTransactionalPool,
  context: ProjectionRunContext | undefined,
  work: (client: PgQueryable) => Promise<T>,
  telemetry: ProjectionTransactionTelemetry,
  control: ProjectionTransactionControl,
): Promise<T> {
  context?.throwIfLeaseLost?.();
  const client = await pool.connect();
  const originalQuery = client.query.bind(client);
  const mutableClient = client as PgPoolClient & { query: PgQueryFunction };
  const afterCommit = new Map<string, () => Promise<void>>();
  let ended = false;
  let committed = false;
  let releaseError: unknown;
  let released = false;
  let appendAdvisoryLockAcquiredAtMs: number | null = null;
  let appendAdvisoryLockRecorded = false;
  const recordAppendAdvisoryLockHold = (outcome: "committed" | "rolled_back" | "released") => {
    if (appendAdvisoryLockAcquiredAtMs === null || appendAdvisoryLockRecorded) {
      return;
    }

    appendAdvisoryLockRecorded = true;
    recordEventStoreAppendAdvisoryLockHold({
      durationMs: Date.now() - appendAdvisoryLockAcquiredAtMs,
      outcome,
      holderKind: telemetry.handlerKind,
      targetContextName: telemetry.targetContextName,
      sourceContextName: telemetry.sourceContextName,
      projectionName: telemetry.projectionName,
      subscriptionName: telemetry.subscriptionName,
    });
  };
  const releaseClient = (error?: unknown) => {
    if (released) {
      return;
    }
    released = true;
    client.release(error);
  };
  const abortGate = createProjectionTransactionAbortGate(client, control.abortSignal, releaseClient);

  try {
    await abortGate.run(() => originalQuery("BEGIN"));
    projectionAfterCommitWork.set(client, afterCommit);
    const timeoutGuard = createProjectionTransactionTimeoutGuard({
      startedAtMs: Date.now(),
      transactionTimeoutMs: normalizeProjectionTransactionTimeoutMs(context?.transactionTimeoutMs),
      throwIfLeaseLost: context?.throwIfLeaseLost,
    });
    mutableClient.query = async <Row = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      timeoutGuard();
      const result = await originalQuery<Row>(text, values);
      if (isRollback(text)) afterCommit.clear();
      if (appendAdvisoryLockAcquiredAtMs === null && isGlobalAppendAdvisoryLockQuery(text, values)) {
        appendAdvisoryLockAcquiredAtMs = Date.now();
      }
      timeoutGuard();
      return result;
    };

    const idleInTransactionSessionTimeoutMs = normalizeProjectionIdleInTransactionSessionTimeoutMs(
      context?.idleInTransactionSessionTimeoutMs,
      pool.idleInTransactionSessionTimeoutMillis,
    );
    if (idleInTransactionSessionTimeoutMs !== null) {
      await abortGate.run(() =>
        client.query("SELECT set_config('idle_in_transaction_session_timeout', $1, true)", [
          `${idleInTransactionSessionTimeoutMs}ms`,
        ]),
      );
    }

    const statementTimeoutMs = normalizeProjectionStatementTimeoutMs(
      context?.statementTimeoutMs,
      timeoutGuard.transactionTimeoutMs,
    );
    if (statementTimeoutMs !== null) {
      await abortGate.run(() =>
        client.query("SELECT set_config('statement_timeout', $1, true)", [`${statementTimeoutMs}ms`]),
      );
    }

    context?.throwIfLeaseLost?.();
    const result = await abortGate.run(() =>
      projectionPools?.has(pool) ? runInGuardedTransaction(client, () => work(client)) : work(client),
    );
    context?.throwIfLeaseLost?.();
    timeoutGuard();
    mutableClient.query = originalQuery;
    const commit = await abortGate.run(() => originalQuery("COMMIT"));
    ended = true;
    assertPgCommitted(commit);
    committed = true;
    recordAppendAdvisoryLockHold("committed");
    return result;
  } catch (error) {
    mutableClient.query = originalQuery;
    if (abortGate.aborted) {
      const abortError = await abortGate.waitForClose();
      releaseError = abortError;
      throw abortError;
    }
    if (ended && !committed) {
      recordAppendAdvisoryLockHold("rolled_back");
    } else if (!ended) {
      try {
        await abortGate.run(() => originalQuery("ROLLBACK"));
        recordAppendAdvisoryLockHold("rolled_back");
      } catch (rollbackError) {
        if (abortGate.aborted) {
          const abortError = await abortGate.waitForClose();
          releaseError = abortError;
          throw abortError;
        }
        releaseError = rollbackError;
      }
    }
    if (releaseError === undefined && isPgConnectionLevelError(error)) {
      releaseError = error;
    }
    throw error;
  } finally {
    abortGate.dispose();
    mutableClient.query = originalQuery;
    recordAppendAdvisoryLockHold("released");
    releaseClient(releaseError);
    projectionAfterCommitWork.delete(client);
    if (committed) {
      for (const [key, run] of afterCommit) {
        // On a projection-aware pool this COMMIT may only have released a savepoint: the outer transaction decides.
        if (!pool.runAfterCommit?.(key, run)) void run().catch(() => undefined);
      }
    }
  }
}

function createProjectionTransactionAbortGate(
  client: PgPoolClient,
  signal: AbortSignal | undefined,
  releaseClient: (error?: unknown) => void,
): Readonly<{
  aborted: boolean;
  run: <T>(operation: () => Promise<T>) => Promise<T>;
  waitForClose: () => Promise<Error>;
  dispose: () => void;
}> {
  let abortError: Error | undefined;
  let closePromise: Promise<void> | undefined;
  let rejectAborted: ((error: Error) => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = reject;
  });
  // The rejection is normally consumed by run(). This also covers the narrow
  // gap between transaction steps without weakening the raced rejection.
  void aborted.catch(() => undefined);

  const abort = () => {
    if (closePromise) {
      return;
    }
    abortError = projectionTransactionAbortReason(signal);
    const abortableClient = client as PgPoolClient & Readonly<{ end?: () => Promise<void> }>;
    closePromise = abortableClient.end
      ? abortableClient.end()
      : Promise.resolve().then(() => releaseClient(abortError));
    void closePromise.then(
      () => rejectAborted?.(abortError!),
      () => rejectAborted?.(abortError!),
    );
  };

  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) {
    abort();
  }

  return {
    get aborted() {
      return abortError !== undefined;
    },
    run: async <T>(operation: () => Promise<T>): Promise<T> => {
      if (!signal) {
        return operation();
      }
      if (abortError) {
        await closePromise?.catch(() => undefined);
        throw abortError;
      }
      return Promise.race([operation(), aborted]);
    },
    waitForClose: async () => {
      await closePromise?.catch(() => undefined);
      return abortError ?? projectionTransactionAbortReason(signal);
    },
    dispose: () => signal?.removeEventListener("abort", abort),
  };
}

function projectionTransactionAbortReason(signal: AbortSignal | undefined): Error {
  return signal?.reason instanceof Error ? signal.reason : new Error("Projection transaction aborted.");
}

function normalizeProjectionIdleInTransactionSessionTimeoutMs(
  idleInTransactionSessionTimeoutMs: number | undefined,
  poolIdleInTransactionSessionTimeoutMs: number | undefined,
): number | null {
  return normalizePositiveIntegerMs(
    idleInTransactionSessionTimeoutMs ??
      poolIdleInTransactionSessionTimeoutMs ??
      DEFAULT_PROJECTION_IDLE_IN_TRANSACTION_SESSION_TIMEOUT_MS,
  );
}

function normalizeProjectionTransactionTimeoutMs(transactionTimeoutMs: number | undefined): number | null {
  return normalizePositiveIntegerMs(transactionTimeoutMs ?? DEFAULT_PROJECTION_TRANSACTION_TIMEOUT_MS);
}

function normalizeProjectionStatementTimeoutMs(
  statementTimeoutMs: number | undefined,
  transactionTimeoutMs: number | null,
): number | null {
  const normalizedStatementTimeoutMs = normalizePositiveIntegerMs(statementTimeoutMs);
  if (normalizedStatementTimeoutMs === null) {
    return transactionTimeoutMs;
  }
  if (transactionTimeoutMs === null) {
    return normalizedStatementTimeoutMs;
  }

  return Math.min(normalizedStatementTimeoutMs, transactionTimeoutMs);
}

function normalizePositiveIntegerMs(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return null;
  }

  return Math.min(Math.ceil(value), MAX_STATEMENT_TIMEOUT_MS);
}

function isGlobalAppendAdvisoryLockQuery(text: string, values: readonly unknown[] | undefined): boolean {
  return (
    text.includes("pg_advisory_xact_lock") &&
    (values ?? []).some((value) => String(value) === EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY)
  );
}

/** To a savepoint or of the whole transaction: a handler that swallows a refused nested COMMIT goes on after either. */
function isRollback(text: string): boolean {
  return /^\s*(?:ROLLBACK|ABORT)\b/i.test(text);
}

function createNestedProjectionClient(scopedDb: PgQueryable): PgPoolClient {
  const savepoints: string[] = [];
  const rollBack = async () => {
    const savepoint = savepoints.pop();
    if (!savepoint) return;
    await scopedDb.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
    await scopedDb.query(`RELEASE SAVEPOINT ${savepoint}`);
  };

  return {
    query: async <Row = Record<string, unknown>>(text: string, values?: readonly unknown[]) => {
      const transactionCommand = normalizeTransactionCommand(text);
      if (transactionCommand === "BEGIN") {
        const savepoint = nextNestedProjectionTransactionSavepoint();
        await scopedDb.query(`SAVEPOINT ${savepoint}`);
        savepoints.push(savepoint);
        return { rows: [] as Row[], rowCount: 0, command: "BEGIN" };
      }

      if (transactionCommand === "COMMIT") {
        const savepoint = savepoints.at(-1);
        if (!savepoint) throw new Error("A nested projection client has no transaction to commit.");
        try {
          await scopedDb.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (error) {
          if ((error as Readonly<{ code?: unknown }> | null)?.code !== IN_FAILED_SQL_TRANSACTION) throw error;
          await rollBack();
          return { rows: [] as Row[], rowCount: 0, command: "ROLLBACK" };
        }
        savepoints.pop();
        return { rows: [] as Row[], rowCount: 0, command: "COMMIT" };
      }

      if (transactionCommand === "ROLLBACK") {
        // One ROLLBACK more than was begun must never reach the enclosing transaction.
        await rollBack();
        return { rows: [] as Row[], rowCount: 0, command: "ROLLBACK" };
      }

      return scopedDb.query<Row>(text, values);
    },
    release: () => undefined,
  };
}

function createProjectionTransactionTimeoutGuard(
  options: Readonly<{
    startedAtMs: number;
    transactionTimeoutMs: number | null;
    throwIfLeaseLost?: () => void;
  }>,
): (() => void) & Readonly<{ transactionTimeoutMs: number | null }> {
  const guard = () => throwIfProjectionTransactionExpired(options);
  return Object.assign(guard, { transactionTimeoutMs: options.transactionTimeoutMs });
}

function throwIfProjectionTransactionExpired(
  options: Readonly<{
    startedAtMs: number;
    transactionTimeoutMs: number | null;
    throwIfLeaseLost?: () => void;
  }>,
): void {
  options.throwIfLeaseLost?.();
  if (options.transactionTimeoutMs === null) {
    return;
  }

  const elapsedMs = Date.now() - options.startedAtMs;
  if (elapsedMs > options.transactionTimeoutMs) {
    throw createProjectionTransactionBudgetExceededError(
      `Projection transaction exceeded ${options.transactionTimeoutMs}ms.`,
    );
  }
}

function normalizeTransactionCommand(text: string): "BEGIN" | "COMMIT" | "ROLLBACK" | null {
  const normalized = text.trim().replace(/;$/, "").toUpperCase();
  // Owner predicate appends request read committed explicitly. They must still
  // use a savepoint in the enclosing projection transaction.
  if (normalized === "BEGIN" || normalized === "BEGIN ISOLATION LEVEL READ COMMITTED") return "BEGIN";
  return normalized === "COMMIT" || normalized === "ROLLBACK" ? normalized : null;
}

function nextNestedProjectionTransactionSavepoint(): string {
  nestedProjectionTransactionSequence += 1;
  return `projection_nested_tx_${nestedProjectionTransactionSequence}`;
}
