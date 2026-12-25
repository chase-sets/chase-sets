import { InventoryDomainError } from "../../../support/runtime-support/common";
import type { NormalizedInventoryImportRow } from "./import-source-adapters";

export type EbayRowConflict =
  | { kind: "listing" | "slab"; first: number; second: number }
  | { kind: "quantity" | "notation" | "parent"; row: number };

export class EbayImportConflict extends InventoryDomainError {
  constructor(
    public readonly conflicts: readonly EbayRowConflict[],
    public readonly total: number,
  ) {
    super("Conflicting eBay import rows.");
  }
}

// A certificate identifies one physical card within its grader, not one copy per
// listing, grade or SKU. Keep significant leading zeroes and ignore placeholders.
function slabIdentity(row: NormalizedInventoryImportRow) {
  const grader = row.values.ebayGrader.normalize("NFKC").trim().toUpperCase().replace(/\s+/gu, " ");
  const certificate = row.values.ebayCertificate
    .normalize("NFKC")
    .toUpperCase()
    .replace(/\s+/gu, "")
    .replace(/^#/u, "");
  if (!grader || !/\d/u.test(certificate) || /^0+$/u.test(certificate) || !/^[A-Z0-9-]+$/u.test(certificate))
    return null;
  const abbreviation = /\((PSA|BGS|CGC|SGC|TAG)\)$/u.exec(grader)?.[1];
  const company = grader === "TECHNICAL AUTHENTICATION & GRADING" ? "TAG" : (abbreviation ?? grader);
  return JSON.stringify([company, certificate]);
}

/** Whether the row names one physical card, by its grader and certificate number. */
export function namesOneCard(row: NormalizedInventoryImportRow): boolean {
  return Boolean(row.values.ebayGrader && row.values.ebayCertificate) && slabIdentity(row) !== null;
}

function variationKey(values: NormalizedInventoryImportRow["values"]) {
  if (values.ebayVariationId) return "id:" + values.ebayVariationId.toLowerCase();
  if (!values.ebayVariationDetails) return "";
  const details = values.ebayVariationDetails
    .normalize("NFKC")
    .toLowerCase()
    .split("|")
    .map((dimension) =>
      dimension
        .split(/[:=]/u)
        .map((value) => value.trim())
        .join("="),
    )
    .sort();
  return "details:" + JSON.stringify(details);
}

const scientificNotation = /^#?[+-]?(?:\d+(?:[.,]\d*)?|[.,]\d+)e[+-]?\d+$/iu;

// Check the whole new file before splitting it into work pages. Never select a
// winner, combine stock, or treat the file as authority to change a live listing.
export function checkEbayImportConflicts(
  rows: readonly NormalizedInventoryImportRow[],
  sourceRowNumbers: readonly number[],
) {
  const slabs = new Map<string, number>();
  const listings = new Map<string, Map<string, number>>();
  const variedItems = new Set<string>();
  for (const { values } of rows) {
    if (values.ebayItemId && (values.ebayVariationDetails || values.ebayVariationId))
      variedItems.add(values.ebayItemId.toLowerCase());
  }
  const conflicts: EbayRowConflict[] = [];
  let total = 0;
  function report(conflict: EbayRowConflict) {
    total++;
    if (conflicts.length < 20) conflicts.push(conflict);
  }
  for (const row of rows) {
    const { values } = row;
    const rowNumber = sourceRowNumbers[row.rowNumber - 1] ?? row.rowNumber;
    if ([values.ebayItemId, values.ebayVariationId, values.ebayCertificate].some((id) => scientificNotation.test(id))) {
      report({ kind: "notation", row: rowNumber });
      continue;
    }
    const slab = slabIdentity(row);
    if (slab) {
      if (Number(values.totalQuantity) > 1) report({ kind: "quantity", row: rowNumber });
      const first = slabs.get(slab);
      if (first !== undefined) report({ kind: "slab", first, second: rowNumber });
      else slabs.set(slab, rowNumber);
    }

    const listing = values.ebayItemId.toLowerCase();
    // A template parent can precede or follow its children. Never infer stock from it.
    if (
      values.ebayVariationDetails.includes(";") ||
      (!values.ebayVariationId && !values.ebayVariationDetails && variedItems.has(listing))
    ) {
      report({ kind: "parent", row: rowNumber });
      continue;
    }
    if (!listing) continue;
    const variation = variationKey(values);
    const variants = listings.get(listing) ?? new Map<string, number>();
    const first = variants.get(variation);
    if (first !== undefined) report({ kind: "listing", first, second: rowNumber });
    if (!variants.has(variation)) variants.set(variation, rowNumber);
    listings.set(listing, variants);
  }
  if (total) throw new EbayImportConflict(conflicts, total);
}
