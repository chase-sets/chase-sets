import { SavedListDomainError } from "../domain/domain";
import { SavedListCanonicalError } from "./anonymous-owner";
import {
  SavedListAuthorizationError,
  SavedListConcurrencyConflictError,
  SavedListHistoryLimitReachedError,
  SavedListIdempotencyConflictError,
} from "./runtime";

/** True for a refusal the request caused. Anything else is a server failure and must not answer 4xx. */
export function isSavedListRequestError(error: unknown): boolean {
  return (
    error instanceof SavedListCanonicalError ||
    error instanceof SavedListDomainError ||
    error instanceof SavedListAuthorizationError ||
    error instanceof SavedListConcurrencyConflictError ||
    error instanceof SavedListIdempotencyConflictError ||
    error instanceof SavedListHistoryLimitReachedError
  );
}
