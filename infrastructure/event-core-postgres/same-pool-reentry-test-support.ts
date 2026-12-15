import pg from "pg";
import type { PgTransactionalPool } from "./types";

export async function endOfflinePool(pool: PgTransactionalPool) {
  if ("end" in pool && typeof pool.end === "function") await pool.end();
}

const emptyResult = Object.freeze({ rows: [], rowCount: 0 });

/**
 * Replaces pg.Client's network methods so pools built by createPgPool hand out clients without a server. Every query
 * returns no rows. Returns a function that restores the real methods.
 */
export function installOfflinePgClients(): () => void {
  const prototype = pg.Client.prototype as unknown as Record<"connect" | "query" | "end", unknown>;
  const saved = { connect: prototype.connect, query: prototype.query, end: prototype.end };
  prototype.connect = (callback?: (error: Error | null) => void) => {
    if (!callback) return Promise.resolve();
    process.nextTick(callback, null);
    return undefined;
  };
  prototype.query = (_text: unknown, values?: unknown, callback?: unknown) => {
    const done = typeof values === "function" ? values : callback;
    if (typeof done !== "function") return Promise.resolve(emptyResult);
    process.nextTick(done as (error: null, result: typeof emptyResult) => void, null, emptyResult);
    return undefined;
  };
  prototype.end = (callback?: () => void) => {
    if (!callback) return Promise.resolve();
    process.nextTick(callback);
    return undefined;
  };
  return () => Object.assign(prototype, saved);
}

/** Takes the violations the guard recorded so far, so a test can assert on them before the Vitest hook sees them. */
export function takeSamePoolReentryViolations(): string[] {
  const store = globalThis as typeof globalThis & { [key: symbol]: string[] | undefined };
  const key = Symbol.for("chase-sets.same-pool-reentry-violations");
  const violations = store[key] ?? [];
  store[key] = [];
  return violations;
}
