import { isPgCommitOutcomeUnknown } from "@chase-sets/event-core-postgres";

/** Whether a COMMIT behind this error got no answer, also when the error was wrapped. The change may be stored. */
export function isCommitOutcomeUnknown(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let at = error; typeof at === "object" && at !== null && !seen.has(at); at = (at as { cause?: unknown }).cause) {
    if (isPgCommitOutcomeUnknown(at)) return true;
    seen.add(at);
  }
  return false;
}

/**
 * Whether another change was stored first, so this one was not. A COMMIT without an answer is no such conflict, although
 * the store gives it the same code: the change may be stored, also a moment later. Only the same attempt can tell.
 */
export function isStoreConflict(error: unknown): boolean {
  return (
    (error as { code?: unknown } | null | undefined)?.code === "concurrency_conflict" && !isCommitOutcomeUnknown(error)
  );
}
