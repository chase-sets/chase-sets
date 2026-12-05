import { ApiError } from "../../../support/shell-support/api/api-error";
import type { CatalogItemPublicationReasonCode } from "../api/runtime";

export type CatalogItemPublicationApiErrorCode = CatalogItemPublicationReasonCode;

export class CatalogItemPublicationApiError extends ApiError {
  public constructor(
    status: number,
    body: unknown,
    public readonly code: CatalogItemPublicationApiErrorCode,
    public readonly readiness: "degraded" | "unavailable" | "outdated" | "precondition",
    public readonly missingTokens: readonly string[],
    public readonly missingFieldIds: readonly string[] = [],
  ) {
    super(status, body);
    this.name = "CatalogItemPublicationApiError";
  }
}

export function catalogItemPublicationApiError(status: number, body: unknown): CatalogItemPublicationApiError | null {
  if (!body || typeof body !== "object" || !("error" in body)) {
    return null;
  }
  const error = (body as Record<string, unknown>).error;
  if (!error || typeof error !== "object") {
    return null;
  }
  const record = error as Record<string, unknown>;
  const code = record.code;
  const readiness = record.readiness;
  if (
    code === "publication-precondition" &&
    record.reason_code === "publication-precondition" &&
    Array.isArray(record.missingFieldIds) &&
    record.missingFieldIds.every((fieldId) => typeof fieldId === "string")
  ) {
    return new CatalogItemPublicationApiError(status, body, code, "precondition", [], record.missingFieldIds);
  }
  if (
    (code !== "display-identity-degraded" &&
      code !== "display-identity-unavailable" &&
      code !== "display-identity-outdated") ||
    (readiness !== "degraded" && readiness !== "unavailable" && readiness !== "outdated") ||
    !Array.isArray(record.missingTokens) ||
    record.missingTokens.some((token) => typeof token !== "string")
  ) {
    return null;
  }
  return new CatalogItemPublicationApiError(status, body, code, readiness, record.missingTokens);
}
