import { isPgConnectionLevelError } from "@chase-sets/event-core-postgres";
import { isCommitOutcomeUnknown } from "./commit-outcome";
import { databaseFailureCode, isConnectTimeout } from "./database-failure";
import { isDomainError } from "./error-handler";

const EVENT_STORE_FAILURES: ReadonlySet<unknown> = new Set(["infrastructure_failure", "payload_too_large"]);
const PROGRAM_ERRORS = [TypeError, SyntaxError, RangeError, ReferenceError, URIError, AggregateError] as const;

const isUnhandledVariant = (error: unknown): error is Error =>
  error instanceof Error && error.message.startsWith("Unhandled variant: ");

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
