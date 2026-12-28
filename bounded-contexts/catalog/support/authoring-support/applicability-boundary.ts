import { parseTypedIdArrayBoundary, parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { CatalogDomainError } from "../runtime-support/common";

/** The Dimensions and Options that a request names in `at`. None for a request without it. */
export function parseApplicabilityBoundary(value: unknown, at: string) {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw new CatalogDomainError(`${at} must be a list of applicability clauses.`);
  }

  return value.map((clause, index) => {
    const candidate = (typeof clause === "object" && clause !== null ? clause : {}) as {
      dimensionId?: unknown;
      optionIds?: unknown;
    };

    return {
      dimensionId: parseTypedIdBoundary(candidate.dimensionId, "dim", `${at}[${index}].dimensionId`),
      optionIds: parseTypedIdArrayBoundary(candidate.optionIds, "chc", `${at}[${index}].optionIds`),
    };
  });
}
