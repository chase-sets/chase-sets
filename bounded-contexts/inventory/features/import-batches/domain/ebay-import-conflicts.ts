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

/** Other names of the grading companies Catalog has. eBay writes most of them as "Certified Guaranty Company (CGC)". */
const gradingCompanyNames: ReadonlyMap<string, string> = new Map([
  ["PROFESSIONAL SPORTS AUTHENTICATOR", "PSA"],
  ["BECKETT", "BGS"],
  ["BGS/BECKETT", "BGS"],
  ["BECKETT GRADING SERVICES", "BGS"],
  ["CGC CARDS", "CGC"],
  ["CERTIFIED GUARANTY COMPANY", "CGC"],
  ["SPORTSCARD GUARANTY CORPORATION", "SGC"],
  ["ACE GRADING", "ACE"],
  ["TAG GRADING", "TAG"],
  ["TECHNICAL AUTHENTICATION & GRADING", "TAG"],
]);

/** One name for a grading company, however a file or Catalog writes it. */
export function gradingCompanyKey(name: string): string {
  const company = name.normalize("NFKC").trim().toUpperCase().replace(/\s+/gu, " ");
  return /\((PSA|BGS|CGC|SGC|ACE|TAG)\)$/u.exec(company)?.[1] ?? gradingCompanyNames.get(company) ?? company;
}

/**
 * The card a row's grader and certificate number name, or null when they name none. A certificate identifies one
 * physical card within its grader, not one copy per listing, grade or SKU. Keep significant leading zeroes and
 * ignore placeholders.
 */
export function rowSlab(
  values: Readonly<{ ebayGrader?: string; ebayCertificate?: string }>,
): Readonly<{ gradingCompany: string; certificationNumber: string }> | null {
  const gradingCompany = gradingCompanyKey(values.ebayGrader ?? "");
  const certificationNumber = (values.ebayCertificate ?? "")
    .normalize("NFKC")
    .toUpperCase()
    .replace(/\s+/gu, "")
    .replace(/^#/u, "");
  return gradingCompany &&
    /\d/u.test(certificationNumber) &&
    !/^0+$/u.test(certificationNumber) &&
    /^[A-Z0-9-]+$/u.test(certificationNumber)
    ? { gradingCompany, certificationNumber }
    : null;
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
    const named = rowSlab(values);
    if (named) {
      const slab = JSON.stringify([named.gradingCompany, named.certificationNumber]);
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
