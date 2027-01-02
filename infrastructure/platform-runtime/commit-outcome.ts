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
