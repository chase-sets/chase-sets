import type { Context } from "hono";
import { conflictResponse, internalErrorResponse, validationFailedResponse } from "@chase-sets/http/responses";
import { isUnhandledVariant } from "@chase-sets/primitives/unhandled-variant";
import { isCommitOutcomeUnknown } from "./commit-outcome";

type EventStoreErrorLike = Readonly<{
  code: string;
  message: string;
}>;

export function isDomainError(error: unknown): error is Error {
  return error instanceof Error && typeof error.name === "string" && error.name.endsWith("DomainError");
}

function isEventStoreError(error: unknown): error is EventStoreErrorLike {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof (error as EventStoreErrorLike).code === "string"
  );
}

export function errorHandler(error: unknown, c: Context): Response {
  // The store calls this a conflict, but the change may be stored, so it is never told as refused.
  if (isCommitOutcomeUnknown(error)) {
    console.error("A change may or may not be stored:", error);
    return c.json(internalErrorResponse(), 500);
  }

  if (isDomainError(error) && !isUnhandledVariant(error)) {
    return c.json(validationFailedResponse(error.message), 400);
  }

  if (isEventStoreError(error)) {
    if (error.code === "concurrency_conflict") {
      return c.json(conflictResponse(error.message), 409);
    }

    console.error("Event store error:", error);
    return c.json(internalErrorResponse(), 500);
  }

  console.error("Unhandled error:", error);
  return c.json(internalErrorResponse(), 500);
}
