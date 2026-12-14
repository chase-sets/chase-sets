import type { PgPoolClient, PgQueryResult, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  adoptSamePoolClient,
  samePoolReentryGuardActive,
} from "@chase-sets/event-core-postgres/same-pool-reentry-guard";
import { OperatorSessionRequestError } from "./request";

const grantLockId = "84518450";
// Serializes operator-extension observation writes across API replicas without blocking grant operations.
export const observationWriteLockId = "84518451";
const unavailable = () => new OperatorSessionRequestError("custody-unavailable", 503);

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
    const boundClient: PgPoolClient = {
      async query<Row>(text: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
        // A failed statement poisons further work, but transaction cleanup must still roll back.
        if ((poisoned && text !== "ROLLBACK") || released || !client) throw unavailable();
        try {
          return await client.query<Row>(text, values);
        } catch (error) {
          // Includes lost COMMIT acknowledgement. ROLLBACK cannot establish its outcome.
          poisoned = true;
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
      },
      release(error) {
        if (error !== undefined) poisoned = true;
      },
    };
    if (samePoolReentryGuardActive && client) adoptSamePoolClient(boundClient, client);
    const bound: PgTransactionalPool = {
      query: boundClient.query,
      async connect() {
        if (poisoned || released) throw unavailable();
        return boundClient;
      },
      idleInTransactionSessionTimeoutMillis: pool.idleInTransactionSessionTimeoutMillis,
    };
    while (!locked) {
      const result = await Promise.race([
        bound.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1::bigint) AS locked", [lockId]),
        deadline,
      ]);
      locked = result.rows[0]?.locked === true;
      if (!locked) await Promise.race([new Promise((resolve) => setTimeout(resolve, 20)), deadline]);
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
      if (locked && !poisoned) {
        try {
          const result = await client.query<{ unlocked: boolean }>(
            "SELECT pg_advisory_unlock($1::bigint) AS unlocked",
            [lockId],
          );
          if (result.rows[0]?.unlocked !== true) poisoned = true;
        } catch {
          poisoned = true;
        }
      }
      released = true;
      client.release(poisoned ? unavailable() : undefined);
    }
    if (poisoned && !workFailed) throw unavailable();
  }
}
