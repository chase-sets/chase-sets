import { InventoryDomainError } from "../../../support/runtime-support/common";
import type { NormalizedInventoryImportRow } from "./import-source-adapters";

type Conflict = { kind: "listing" | "slab"; first: number; second: number } | { kind: "quantity"; row: number };

export class EbayImportConflict extends InventoryDomainError {
  constructor(public readonly conflict: Conflict) {
    super("Conflicting eBay import rows.");
  }
}

// A certificate identifies one physical card within its grader, not one copy per
// listing, grade or SKU. Keep significant leading zeroes and ignore placeholders.
function slabIdentity(row: NormalizedInventoryImportRow) {
  const grader = row.values.ebayGrader.normalize("NFKC").trim().toUpperCase().replace(/\s+/gu, " ");
  const certificate = row.values.ebayCertificate.normalize("NFKC").toUpperCase().replace(/\s+/gu, "");
  if (!grader || !/\d/u.test(certificate) || !/^[A-Z0-9-]+$/u.test(certificate)) return null;
  const abbreviation = /\((PSA|BGS|CGC|SGC)\)$/u.exec(grader)?.[1];
  return JSON.stringify([abbreviation ?? grader, certificate]);
}

// Check the whole new file before splitting it into work pages. Never select a
// winner, combine stock, or treat the file as authority to change a live listing.
export function checkEbayImportConflicts(
  rows: readonly NormalizedInventoryImportRow[],
  sourceRowNumbers: readonly number[],
) {
  const slabs = new Map<string, number>();
  const listings = new Map<string, Map<string, number>>();
  for (const row of rows) {
    const { values } = row;
    const rowNumber = sourceRowNumbers[row.rowNumber - 1] ?? row.rowNumber;
    const slab = slabIdentity(row);
    if (slab) {
      if (Number(values.totalQuantity) > 1) throw new EbayImportConflict({ kind: "quantity", row: rowNumber });
      const first = slabs.get(slab);
      if (first !== undefined) throw new EbayImportConflict({ kind: "slab", first, second: rowNumber });
      slabs.set(slab, rowNumber);
    }

    const listing = values.ebayItemId.toLowerCase();
    if (!listing) continue;
    const variation = values.ebayVariationId.toLowerCase();
    const variants = listings.get(listing) ?? new Map<string, number>();
    // An unspecified variation overlaps every row under that listing.
    const first = variation ? (variants.get(variation) ?? variants.get("")) : variants.values().next().value;
    if (first !== undefined) throw new EbayImportConflict({ kind: "listing", first, second: rowNumber });
    variants.set(variation, rowNumber);
    listings.set(listing, variants);
  }
}
