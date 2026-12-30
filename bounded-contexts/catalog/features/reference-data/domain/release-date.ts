import { isCatalogDate } from "../../../support/runtime-support/catalog-dates";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import type { ReferenceRecordCommand } from "./domain";

/**
 * The Scope Registry keeps a record's `release-date` in a date column, so one that does not exist would stop
 * that record there. Only the attributes a command brings are read, never the ones already recorded.
 */
export function assertReleaseDateExists(command: ReferenceRecordCommand): void {
  if (command.type !== "CreateReferenceRecord" && command.type !== "ReviseReferenceRecord") {
    return;
  }
  for (const [key, value] of Object.entries(command.attributes ?? {})) {
    if (key.trim().toLowerCase() !== "release-date" || typeof value !== "string" || !value.trim()) {
      continue;
    }
    if (!isCatalogDate(value.trim())) {
      throw new CatalogDomainError(
        "The release-date attribute must be a date that exists, written as YYYY-MM-DD, for example 2024-01-26.",
      );
    }
  }
}
