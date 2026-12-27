/**
 * A serialization failure or deadlock: another transaction changed a row this one held or read.
 * The event store wraps the database's error, and keeps its code in the details.
 */
export function isConcurrentChange(error: unknown): boolean {
  const { code, details } = (error ?? {}) as { code?: unknown; details?: { postgresCode?: unknown } | null };
  return [code, details?.postgresCode].some((candidate) => candidate === "40001" || candidate === "40P01");
}
