import type { SchemaBootstrapOptions } from "@chase-sets/bounded-context-runtime";

/** A large database needs minutes for its unlogged tables, and the seeds need the rest of the Job's 780 s. */
const BEGIN_WITHIN_MS = 180_000;
const END_AFTER_MS = 540_000;

/**
 * What a release's bootstrap does with projection tables that are still unlogged, by what its environment says in
 * CHASE_SETS_LOG_PROJECTION_TABLES. Readers wait while a large table is written again, so it has to ask for that. The
 * native bootstrap, in native/src/release_bootstrap.rs, asks the same setting and takes the same time.
 */
export function logTablesInRelease(
  setting: string | undefined,
  startedAt: number,
): NonNullable<SchemaBootstrapOptions["logTables"]> {
  return setting === "true" ? { beginUntil: startedAt + BEGIN_WITHIN_MS, endAt: startedAt + END_AFTER_MS } : "count";
}
