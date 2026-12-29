import { isIsoInstant } from "@chase-sets/primitives/iso-utc-timestamp";

/** A date or time that exists, as Catalog records it: ISO 8601, or a day with slashes as Scrydex writes it. */
export function isCatalogDate(value: string): boolean {
  return isIsoInstant(value.replace(/^(\d{4})\/(\d{2})\/(\d{2})$/, "$1-$2-$3"));
}
