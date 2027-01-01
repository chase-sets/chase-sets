import { isPgCommitOutcomeUnknown, isPgConnectionLevelError } from "@chase-sets/event-core-postgres";
import { databaseFailureCode, isConnectTimeout } from "./database-failure";
import { isDomainError } from "./error-handler";

const EVENT_STORE_FAILURES: ReadonlySet<unknown> = new Set(["infrastructure_failure", "payload_too_large"]);
const PROGRAM_ERRORS = [TypeError, SyntaxError, RangeError, ReferenceError, URIError, AggregateError] as const;

const isUnhandledVariant = (error: unknown): error is Error =>
  error instanceof Error && error.message.startsWith("Unhandled variant: ");

/** Whether a COMMIT behind this error got no answer, also when the error was wrapped. The change may be stored. */
function isCommitOutcomeUnknown(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let at = error; typeof at === "object" && at !== null && !seen.has(at); at = (at as { cause?: unknown }).cause) {
    if (isPgCommitOutcomeUnknown(at)) return true;
    seen.add(at);
  }
  return false;
}

/**
 * Whether an error is certainly a failure of ours and not a refusal written for the caller. It says no
 * when it can't tell: many refusals are plain errors, and some carry a code of their own.
 */
export function isInternalFailure(error: unknown): boolean {
  if (isUnhandledVariant(error) || isCommitOutcomeUnknown(error)) return true;
  if (isDomainError(error)) return false;
  if (PROGRAM_ERRORS.some((kind) => error instanceof kind)) return true;
  if (typeof error !== "object" || error === null) return false;
  if ("code" in error && EVENT_STORE_FAILURES.has(error.code)) return true;
  if (error instanceof Error && (isConnectTimeout(error) || databaseFailureCode(error) !== undefined)) return true;
  return isPgConnectionLevelError(error);
}

/** What to log about an internal failure. The words of these two quote the value they stopped at. */
export function loggableFailure(error: unknown): unknown {
  if (!isUnhandledVariant(error) && !(error instanceof SyntaxError)) return error;
  const frames = error.stack?.split("\n").filter((line) => /^\s+at /u.test(line)) ?? [];
  return { name: error.name, stack: frames.join("\n") };
}
