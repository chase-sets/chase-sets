import { CatalogDomainError } from "../runtime-support/common";

/** What a request sends as `at`, which has to be a list of texts, each as it was written. */
export function parseTextListBoundary(value: unknown, at: string): string[] {
  if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === "string")) {
    throw new CatalogDomainError(`${at} must be a list of texts.`);
  }
  return value;
}

/** Whether a rule that a request sends is required. */
export function parseRequiredBoundary(value: unknown, at: string): boolean {
  if (typeof value !== "boolean") {
    throw new CatalogDomainError(`${at} must be true or false.`);
  }
  return value;
}
