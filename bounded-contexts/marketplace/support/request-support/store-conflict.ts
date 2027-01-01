import { isPgCommitOutcomeUnknown } from "@chase-sets/event-core-postgres";

/**
 * Whether another change was stored first, so this one was not. A COMMIT without an answer is no such conflict, although
 * the store gives it the same code: the change may be stored, also a moment later. Only the same attempt can tell.
 */
export function isStoreConflict(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null | undefined)?.code === "concurrency_conflict" &&
    !isPgCommitOutcomeUnknown(error)
  );
}
