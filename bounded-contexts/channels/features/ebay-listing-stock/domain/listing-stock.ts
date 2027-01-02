import { createHash } from "node:crypto";
import { catalogSeedIds, gradesAwardedBy } from "@chase-sets/catalog-seed/ids";
import {
  ebayCertificate,
  ebayCondition,
  ebayConditionKey,
  identifyingCertificate,
  titleNamesGrader,
  unnamedGrader,
} from "../../ebay-connection/domain/condition";
import type { EbayLegacyListing } from "../../ebay-connection/domain/legacy-listings";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";

/** The most listings a seller confirms at once. */
export const maximumStockListings = 25;
/** The most listings shown at once. */
export const shownStockListings = 200;
/** How often a seller's listings are read for this in a rolling day, apart from the checks they ask for. */
export const stockReadsPerDay = 6;
/** A list older than this says too little about what is still for sale on eBay. */
export const stockListSeconds = 3600;

const { form, gradingCompany, grade } = catalogSeedIds.dimensions;

// The words on the slab, as the catalog's own options have them.
const companies: readonly (readonly [optionId: string, label: string])[] = [
  [gradingCompany.optionIds.psa, "PSA"],
  [gradingCompany.optionIds.bgs, "BGS"],
  [gradingCompany.optionIds.cgc, "CGC"],
  [gradingCompany.optionIds.sgc, "SGC"],
  [gradingCompany.optionIds.ace, "ACE"],
  [gradingCompany.optionIds.tag, "TAG"],
  [gradingCompany.optionIds.rcg, "RCG"],
  [gradingCompany.optionIds.bccg, "BCCG"],
  [gradingCompany.optionIds.ags, "AGS"],
  [gradingCompany.optionIds.fcg, "FCG"],
];
const grades: readonly (readonly [optionId: string, label: string])[] = [
  [grade.optionIds.gemMint10, "Gem Mint 10"],
  [grade.optionIds.pristine10, "Pristine 10"],
  [grade.optionIds.mint95, "Mint 9.5"],
  [grade.optionIds.mint9, "Mint 9"],
  [grade.optionIds.nmMt85, "NM-MT 8.5"],
  [grade.optionIds.nmMt8, "NM-MT 8"],
  [grade.optionIds.nm7, "NM 7"],
  [grade.optionIds.ex6, "EX 6"],
  [grade.optionIds.ex5, "EX 5"],
  [grade.optionIds.vg4, "VG 4"],
  [grade.optionIds.good3, "Good 3"],
  [grade.optionIds.good2, "Good 2"],
  [grade.optionIds.poor1, "Poor 1"],
  [grade.optionIds.number10, "10"],
  [grade.optionIds.crownJewel10, "Crown Jewel 10"],
  [grade.optionIds.legendary10, "Legendary 10"],
  [grade.optionIds.number95, "9.5"],
  [grade.optionIds.number9, "9"],
  [grade.optionIds.number85, "8.5"],
  [grade.optionIds.number8, "8"],
  [grade.optionIds.number75, "7.5"],
  [grade.optionIds.number7, "7"],
  [grade.optionIds.number65, "6.5"],
  [grade.optionIds.number6, "6"],
  [grade.optionIds.number55, "5.5"],
  [grade.optionIds.number5, "5"],
  [grade.optionIds.number45, "4.5"],
  [grade.optionIds.number4, "4"],
  [grade.optionIds.number35, "3.5"],
  [grade.optionIds.number3, "3"],
  [grade.optionIds.number25, "2.5"],
  [grade.optionIds.number2, "2"],
  [grade.optionIds.number15, "1.5"],
  [grade.optionIds.number1, "1"],
];

export type SlabOption = Readonly<{ dimensionId: string; optionId: string }>;
export type SlabGrade = Readonly<{ optionId: string; label: string }>;

export const slabOptions = (companyId: string, gradeId: string): readonly SlabOption[] => [
  { dimensionId: form.dimensionId, optionId: form.optionIds.graded },
  { dimensionId: gradingCompany.dimensionId, optionId: companyId },
  { dimensionId: grade.dimensionId, optionId: gradeId },
];

type Slab = { companyId: string; company: string; grades: SlabGrade[] };
/** eBay's words for a slab, back to the company and grades they can mean. One value can stand for two grades. */
const slabs = new Map<string, Slab[]>();
for (const [companyId, company] of companies)
  for (const [optionId, label] of grades) {
    if (!gradesAwardedBy(companyId)?.has(optionId)) continue;
    const condition = ebayCondition(slabOptions(companyId, optionId), true);
    if (!condition) continue;
    const key = ebayConditionKey(condition);
    const same = slabs.get(key) ?? [];
    const known = same.find((slab) => slab.companyId === companyId);
    if (known) known.grades.push({ optionId, label });
    else slabs.set(key, [...same, { companyId, company, grades: [{ optionId, label }] }]);
  }

/** The one company a listing's slab can be from, or nothing when eBay and the title leave it open. */
function slabOf(title: string | null, condition: string | null): Slab | undefined {
  const fits = (slabs.get(condition ?? "") ?? []).filter(
    ({ companyId, grades: [first] }) =>
      !unnamedGrader(slabOptions(companyId, first!.optionId)) || titleNamesGrader(title, companyId),
  );
  return fits.length === 1 ? fits[0] : undefined;
}

/** A live listing of one graded card, which can become one inventory item. */
export type StockChoice = Readonly<{
  /** Names exactly this listing as eBay showed it. */
  key: string;
  listingId: string;
  title: string | null;
  priceUsd: string;
  certificate: string;
  companyId: string;
  company: string;
  /** What eBay's grade can mean: usually one, and two for a 10. */
  grades: readonly SlabGrade[];
}>;

/** Why a listing can't be added from here. */
export type StockSkip =
  | "format"
  | "marketplace"
  | "on-hold"
  | "variations"
  | "lot"
  | "quantity"
  | "price"
  // No grader, grade and certificate number together, so nothing would tell two copies apart.
  | "not-a-slab"
  // A grader or grade Chase Sets has no option for.
  | "grading"
  // The same certificate is on more than one listing.
  | "duplicate"
  // The certificate is on an item in stock already.
  | "in-inventory"
  // The seller's last listing check did not see the certificate for sale.
  | "unchecked";

export type StockGroup = Readonly<{ reason: StockSkip; count: number; titles: readonly string[] }>;
export type StockList = Readonly<{ proof: string; choices: readonly StockChoice[]; skipped: readonly StockGroup[] }>;

const shownTitles = 20;

export function groupSkipped(skipped: readonly Readonly<{ reason: StockSkip; title: string | null }>[]): StockGroup[] {
  const groups = new Map<StockSkip, { count: number; titles: string[] }>();
  for (const { reason, title } of skipped) {
    const group = groups.get(reason) ?? { count: 0, titles: [] };
    group.count++;
    if (title && group.titles.length < shownTitles) group.titles.push(title);
    groups.set(reason, group);
  }
  return [...groups].map(([reason, group]) => ({ reason, ...group }));
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Sorts a seller's live listings into slabs that can become inventory and those that can't, with the reason. */
export function judgeStockListings(
  scope: Readonly<{ bindingId: string; setupGeneration: number }>,
  listings: readonly EbayLegacyListing[],
  single: ReadonlySet<string>,
): StockList {
  const slab = (listing: EbayLegacyListing) => {
    const [item] = listing.items;
    const certificate = identifyingCertificate(item?.certificate ?? null);
    return certificate && item!.graded === "complete" ? { certificate, item: item! } : null;
  };
  const byCertificate = new Map<string, { listing: EbayLegacyListing; company?: string; condition: string | null }[]>();
  for (const listing of listings) {
    const found = slab(listing);
    if (!found) continue;
    const { condition } = found.item;
    const same = byCertificate.get(found.certificate) ?? [];
    byCertificate.set(found.certificate, [
      ...same,
      { listing, company: slabOf(listing.title, condition)?.company, condition },
    ]);
  }
  // Another listing of the same slab, or one that eBay and its title leave open and that could be it.
  const listedTwice = (listing: EbayLegacyListing, certificate: string, company: string, condition: string | null) =>
    byCertificate
      .get(certificate)!
      .some(
        (other) =>
          other.listing !== listing &&
          (other.company === company || (other.company === undefined && other.condition === condition)),
      );
  const choices: StockChoice[] = [];
  const skipped: { reason: StockSkip; title: string | null }[] = [];
  for (const listing of listings) {
    const { listingId, title } = listing;
    const found = slab(listing);
    const known = found && slabOf(title, found.item.condition);
    const reason: StockSkip | null =
      listing.format !== "FIXED_PRICE"
        ? "format"
        : listing.marketplace !== "EBAY_US"
          ? "marketplace"
          : listing.onHold
            ? "on-hold"
            : listing.items.length !== 1 || !single.has(listingId)
              ? "variations"
              : listing.lotSize !== null && listing.lotSize !== 1
                ? "lot"
                : !found
                  ? "not-a-slab"
                  : !known
                    ? "grading"
                    : found.item.quantity !== 1
                      ? "quantity"
                      : !sellable(found.item.priceUsd)
                        ? "price"
                        : listedTwice(listing, found.certificate, known.company, found.item.condition)
                          ? "duplicate"
                          : null;
    if (reason) skipped.push({ reason, title });
    else
      choices.push({
        key: digest([scope.bindingId, scope.setupGeneration, listing]),
        listingId,
        title,
        priceUsd: found!.item.priceUsd!,
        certificate: found!.certificate,
        ...known!,
      });
  }
  return {
    proof: digest([scope.bindingId, choices.map(({ key }) => key)]),
    choices,
    skipped: groupSkipped(skipped),
  };
}

/** A price a draft listing can have. */
const sellable = (price: string | null) =>
  price !== null && /^\d{1,10}(?:\.\d{1,2})?$/u.test(price) && Number(price) > 0;

/** Compares certificate numbers however each side writes them. */
export const slabIdentity = (company: string, certificate: string) =>
  JSON.stringify([company.trim().toUpperCase(), ebayCertificate(certificate)]);

export type StockPick = Readonly<{ key: string; catalogItemId: string; gradeId: string }>;
export type StockCommand =
  | Readonly<{ intent: "read" }>
  | Readonly<{
      intent: "add";
      proof: string;
      storageLocationId: string;
      listings: readonly StockPick[];
      /** Also brings the photos of these eBay listings into the new draft listings. */
      photos: boolean;
    }>
  // Goes on with listings a confirmation did not get to.
  | Readonly<{ intent: "finish" }>;

const token = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const name = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9]*_[A-Za-z0-9_-]{1,180}$/u.test(value);

export function parseStockCommand(value: unknown): StockCommand {
  const refuse = (): never => {
    throw new EbaySetupError("invalid-selection");
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) return refuse();
  const { intent, proof, storageLocationId, listings, photos = false } = value as Record<string, unknown>;
  const size = Object.keys(value).length;
  if ((intent === "read" || intent === "finish") && size === 1) return { intent };
  if (
    intent !== "add" ||
    size !== (Object.hasOwn(value, "photos") ? 5 : 4) ||
    typeof photos !== "boolean" ||
    !token(proof) ||
    typeof storageLocationId !== "string" ||
    !storageLocationId ||
    storageLocationId.length > 200 ||
    !Array.isArray(listings) ||
    !listings.length ||
    listings.length > maximumStockListings
  )
    return refuse();
  const picks = listings.map((entry: unknown): StockPick => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).length !== 3) return refuse();
    const { key, catalogItemId, gradeId } = entry as Record<string, unknown>;
    return token(key) && name(catalogItemId) && name(gradeId) ? { key, catalogItemId, gradeId } : refuse();
  });
  if (new Set(picks.map(({ key }) => key)).size !== picks.length) return refuse();
  return { intent, proof, storageLocationId, listings: picks, photos };
}

/** What became of a listing the seller confirmed. */
export const stockStatuses = [
  // Confirmed, and not added yet.
  "waiting",
  "added",
  "refused",
] as const;
export type StockStatus = (typeof stockStatuses)[number];
export type StockRefusal =
  | "certificate"
  | "location"
  | "card"
  // The card has no product for this grader and grade yet.
  | "grade"
  | "unchecked"
  // It became an item before, which has none in stock now.
  | "sold-out";
