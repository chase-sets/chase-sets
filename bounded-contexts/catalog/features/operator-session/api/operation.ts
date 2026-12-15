import {
  isPgConnectionLevelError,
  type PgPoolClient,
  type PgQueryResult,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import {
  adoptSamePoolClient,
  samePoolReentryGuardActive,
} from "@chase-sets/event-core-postgres/same-pool-reentry-guard";
import { OperatorSessionRequestError } from "./request";

const grantLockId = "84518450";
// Serializes operator-extension observation writes across API replicas without blocking grant operations.
export const observationWriteLockId = "84518451";
const unavailable = () => new OperatorSessionRequestError("custody-unavailable", 503);
let savepointSequence = 0;
// Work queued by code running inside a bound lock transaction, run once that transaction commits.
const afterLockCommit = new WeakMap<PgTransactionalPool, (() => void)[]>();

/**
 * Queues `run` until the operator-session lock transaction behind `pool` commits, when
 * `pool` is one bound by `withOperatorSessionBackend`; a transaction opened on it only
 * releases a savepoint. Returns false for any other pool. `run` is best effort: it is
 * skipped when the lock transaction is discarded, and its errors are ignored.
 */
export function afterOperatorSessionCommit(pool: PgTransactionalPool, run: () => void): boolean {
  const queue = afterLockCommit.get(pool);
  if (!queue) return false;
  queue.push(run);
  return true;
}

function transactionCommand(text: string): "BEGIN" | "COMMIT" | "ROLLBACK" | "OTHER" | null {
  const normalized = text.trim().replace(/;$/, "").replace(/\s+/g, " ").toUpperCase();
  if (normalized === "BEGIN" || normalized === "BEGIN ISOLATION LEVEL READ COMMITTED") return "BEGIN";
  if (normalized === "COMMIT" || normalized === "ROLLBACK") return normalized;
  // Statements that would end or replace the lock transaction. Savepoints inside it are ordinary statements.
  const endsTransaction =
    /^(BEGIN|START TRANSACTION|COMMIT|END|ABORT|PREPARE TRANSACTION)\b/.test(normalized) ||
    (/^ROLLBACK\b/.test(normalized) && !/^ROLLBACK( WORK| TRANSACTION)? TO\b/.test(normalized));
  return endsTransaction ? "OTHER" : null;
}

/**
 * Runs `work` on one backend while holding a transaction-scoped advisory lock.
 * Query pools are PgBouncer transaction pools, so the lock and every statement
 * of `work` share one transaction: that pins one server backend and ends the
 * lock with the transaction. Transactions `work` opens become savepoints, and a
 * statement that fails inside one aborts only that savepoint until it rolls
 * back. The lock transaction commits when `work` settles; any other failed
 * statement, a connection failure, or a savepoint left open discards it with
 * its connection.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12537
 */
export async function withOperatorSessionBackend<T>(
  pool: PgTransactionalPool,
  work: (bound: PgTransactionalPool) => Promise<T>,
  lockId: string = grantLockId,
): Promise<T> {
  let client: PgPoolClient | undefined;
  let poisoned = false;
  let locked = false;
  let released = false;
  let expired = false;
  let workFailed = false;
  let committed = false;
  const committedWork: (() => void)[] = [];
  let openSavepoints = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expired = poisoned = true;
      if (client && !released) {
        released = true;
        client.release(unavailable());
      }
      reject(unavailable());
    }, 5000);
  });
  async function run<Row>(
    text: string,
    values?: readonly unknown[],
    abortSavepoint?: () => void,
  ): Promise<PgQueryResult<Row>> {
    if (poisoned || released || !client) throw unavailable();
    try {
      return await client.query<Row>(text, values);
    } catch (error) {
      // A statement error inside a savepoint leaves the transaction recoverable by rolling back
      // to it. Anything else, including a lost COMMIT acknowledgement, discards the lock transaction.
      if (abortSavepoint && !isPgConnectionLevelError(error)) abortSavepoint();
      else poisoned = true;
      const sqlstate =
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string" &&
        /^[0-9A-Z]{5}$/.test(error.code)
          ? error.code
          : "unknown";
      console.warn(JSON.stringify({ operation: "operator-session.query", sqlstate }));
      throw unavailable();
    }
  }
  // Only the lock transaction's owner may end it; any other transaction control discards it.
  function refuseTransactionControl() {
    poisoned = true;
    return unavailable();
  }
  function nestedClient(): PgPoolClient {
    const savepoints: string[] = [];
    // Like the server, refuse everything but a rollback after a failed statement in a savepoint.
    let aborted = false;
    return {
      async query<Row>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
        const command = transactionCommand(text);
        if (aborted && command !== "COMMIT" && command !== "ROLLBACK") throw unavailable();
        if (command === "BEGIN") {
          const savepoint = `operator_session_${++savepointSequence}`;
          await run(`SAVEPOINT ${savepoint}`);
          savepoints.push(savepoint);
          openSavepoints++;
          return { rows: [], rowCount: 0 };
        }
        if (command === "COMMIT" || command === "ROLLBACK") {
          const savepoint = savepoints.pop();
          if (!savepoint) {
            if (command === "ROLLBACK") return { rows: [], rowCount: 0 };
            throw refuseTransactionControl();
          }
          openSavepoints--;
          const failed = aborted;
          aborted = false;
          if (command === "COMMIT") {
            // The server refuses to release a savepoint whose statement failed.
            if (failed) throw refuseTransactionControl();
            await run(`RELEASE SAVEPOINT ${savepoint}`);
          } else if (!poisoned) {
            await run(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            await run(`RELEASE SAVEPOINT ${savepoint}`);
          }
          return { rows: [], rowCount: 0 };
        }
        if (command === "OTHER") throw refuseTransactionControl();
        return run<Row>(
          text,
          values,
          savepoints.length > 0
            ? () => {
                aborted = true;
              }
            : undefined,
        );
      },
      release(error) {
        if (error !== undefined) poisoned = true;
      },
    };
  }
  try {
    await Promise.race([
      pool.connect().then((value) => {
        if (expired) {
          value.release(unavailable());
          throw unavailable();
        }
        client = value;
      }),
      deadline,
    ]);
    const bound: PgTransactionalPool = {
      async query<Row>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
        if (transactionCommand(text) !== null) throw refuseTransactionControl();
        return run<Row>(text, values);
      },
      async connect() {
        if (poisoned || released) throw unavailable();
        const adapter = nestedClient();
        if (samePoolReentryGuardActive && client) adoptSamePoolClient(adapter, client);
        return adapter;
      },
      idleInTransactionSessionTimeoutMillis: pool.idleInTransactionSessionTimeoutMillis,
    };
    afterLockCommit.set(bound, committedWork);
    const idleTimeout = pool.idleInTransactionSessionTimeoutMillis;
    while (!locked) {
      // Each attempt is its own transaction, so a waiter never pins a backend between attempts.
      await Promise.race([run("BEGIN"), deadline]);
      if (typeof idleTimeout === "number" && Number.isFinite(idleTimeout) && idleTimeout > 0) {
        await Promise.race([
          run("SELECT set_config('idle_in_transaction_session_timeout', $1, true)", [`${Math.ceil(idleTimeout)}ms`]),
          deadline,
        ]);
      }
      const result = await Promise.race([
        run<{ locked: boolean }>("SELECT pg_try_advisory_xact_lock($1::bigint) AS locked", [lockId]),
        deadline,
      ]);
      locked = result.rows[0]?.locked === true;
      if (!locked) {
        await Promise.race([run("ROLLBACK"), deadline]);
        await Promise.race([new Promise((resolve) => setTimeout(resolve, 20)), deadline]);
      }
    }
    clearTimeout(timer);
    try {
      return await work(bound);
    } catch (error) {
      workFailed = true;
      throw error;
    }
  } finally {
    clearTimeout(timer);
    if (client && !released) {
      // An inner transaction left open must not be committed by the lock transaction.
      if (openSavepoints > 0) poisoned = true;
      if (locked && !poisoned) {
        try {
          await client.query("COMMIT");
          committed = true;
        } catch {
          poisoned = true;
        }
      }
      released = true;
      // Releasing with an error destroys the connection, which ends an uncommitted transaction and its lock.
      client.release(poisoned ? unavailable() : undefined);
    }
    if (committed)
      for (const run of committedWork) {
        try {
          run();
        } catch {
          // Best effort: work after commit must not fail a committed operation.
        }
      }
    if (poisoned && !workFailed) throw unavailable();
  }
}
