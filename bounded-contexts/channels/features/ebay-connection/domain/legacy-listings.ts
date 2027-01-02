// Listings the seller made outside the Inventory API (Seller Hub, the Trading
// API or older tools). Inventory discovery cannot see them, so the listing
// census reads them separately and holds the matching stock. eBay's
// bulkMigrateListing moves an eligible fixed-price listing into the Inventory
// API once, after which the ordinary link and manage flow applies.

export type EbayLegacyItem = Readonly<{
  // sha256 of the seller's SKU, like an Inventory offer's variation. Null when
  // the item has no custom label (SKU), which eBay requires for a move.
  variation: string | null;
  product: string | null;
  quantity: number | null;
  priceUsd: string | null;
  // Comparable with the condition of stock. Null when the listing states no
  // card condition, grader or grade.
  condition: string | null;
  certificate: string | null;
  // A graded card states its grader, grade and certificate together.
  graded: "complete" | "partial" | "none";
}>;

export type EbayLegacyListing = Readonly<{
  listingId: string;
  title: string | null;
  format: string | null;
  marketplace: string | null;
  onHold: boolean;
  lotSize: number | null;
  items: readonly EbayLegacyItem[];
}>;

export type LegacyCensus =
  | Readonly<{ status: "complete"; listings: readonly EbayLegacyListing[] }>
  // The grant predates the census scope: nothing outside the Inventory API is known.
  | Readonly<{ status: "needs-access" }>
  // eBay answered in a shape Chase Sets does not recognize: nothing is known,
  // nothing moves and matching stock stays held.
  | Readonly<{ status: "unreadable" }>
  // The check ran out of its reserved listing census calls before finishing.
  | Readonly<{ status: "deferred" }>;

export type LegacyBlocker =
  | "format"
  | "marketplace"
  | "on-hold"
  | "variations"
  | "missing-sku"
  | "lot"
  | "price"
  | "quantity"
  | "grading"
  // The same graded certificate appears on more than one eBay listing.
  | "duplicate"
  // The same SKU, product or Chase Sets stock is already on another live eBay
  // listing (through the Inventory API or outside it): moving this one would
  // leave two listings selling one copy.
  | "listed-twice"
  // No exact Catalog product with these options is in the seller's inventory.
  | "unmatched"
  // The inventory has the product but not this copy in the listed quantity, condition and grade.
  | "stock"
  // eBay was just asked to move it and doesn't show it as moved yet.
  | "move-open";

// A confirmation moves at most this many listings. They go to eBay five at a time in the background.
export const maximumAdoptions = 50;

// eBay moves only fixed-price listings whose every item has a SKU. Chase Sets
// links one offer to one physical item, so it moves single-item US listings
// it could then manage: a lot or a multi-variation listing stays on eBay.
export function legacyBlocker(
  listing: EbayLegacyListing,
): Exclude<LegacyBlocker, "duplicate" | "listed-twice" | "unmatched" | "stock" | "move-open"> | null {
  if (listing.format !== "FIXED_PRICE") return "format";
  if (listing.marketplace !== "EBAY_US") return "marketplace";
  if (listing.onHold) return "on-hold";
  if (listing.items.length !== 1) return "variations";
  const item = listing.items[0]!;
  if (!item.variation) return "missing-sku";
  if (listing.lotSize !== null && listing.lotSize !== 1) return "lot";
  if (!item.priceUsd) return "price";
  if (item.quantity === null || item.quantity < 1 || (item.certificate !== null && item.quantity !== 1))
    return "quantity";
  if (item.graded === "partial") return "grading";
  return null;
}
// Resumable progress through the census pages, saved with the inventory checkpoint.
export type LegacyProgress = {
  cursor: string | null;
  page: number;
  total: number | null;
  done: boolean;
  listings: EbayLegacyListing[];
};

// eBay's default limit for sellerListingSearch is 5,000 calls a day per
// application (developer.ebay.com/develop/api/sell/api_call_limits). The
// census keeps well under it for the whole app, and spaces each seller's
// checks so one account cannot spend the day. A check reserves its worst case
// before it starts and returns what it did not use when it ends.
export type CensusLimits = Readonly<{
  // Between two scans the seller asks for (confirmations are not spaced).
  cooldownSeconds: number;
  // Checks of any kind every seller has in a rolling day. While they cost few calls there are more: dayOf.
  sellerChecksPerDay: number;
  // Census calls reserved across every seller in a rolling day.
  appCallsPerDay: number;
  // Reserved per check: every page of the largest census plus one repeat per attempt.
  callsPerCheck: number;
  // The rolling window the daily limits count over.
  windowSeconds: number;
}>;
export const maximumLegacyPages = 30;
export const censusLimits: CensusLimits = {
  cooldownSeconds: 120,
  sellerChecksPerDay: 24,
  appCallsPerDay: 2000,
  callsPerCheck: maximumLegacyPages + 3,
  windowSeconds: 24 * 60 * 60,
};
export type CensusDeferral = "seller-cooldown" | "seller-daily" | "app-daily";
export type CensusUsage = Readonly<{
  // Seconds since this seller's last scan reservation, or null for none today.
  sinceScanSeconds: number | null;
  sellerChecks: number;
  // What those checks reserved, settled ones at what they used.
  sellerCalls: number;
  appCalls: number;
}>;
export type CensusIntent = "scan" | "review" | "manage" | "adopt";
// A store of ordinary size takes a few calls per check. Until a seller's day has cost ten calls for
// each of its checks, it holds four times as many. The checks a seller keeps count at their worst case,
// so what comes before them can't use up those calls.
export function dayOf({ sellerChecksPerDay: checks, callsPerCheck }: CensusLimits, kept: number) {
  return { checks, longChecks: checks * 4, calls: checks * 10 - kept * callsPerCheck };
}
// The seller's last checks of the day finish what was begun: a move leaves room for managing, and
// everything before it leaves room for both.
export function checksKept(intent: CensusIntent): number {
  return intent === "manage" ? 0 : intent === "adopt" ? 1 : 2;
}
// Every limit that refuses this check now. It can start once the last of them leaves room.
export function censusDeferrals(
  usage: CensusUsage,
  intent: CensusIntent,
  limits: CensusLimits = censusLimits,
  kept = 0,
): CensusDeferral[] {
  const deferrals: CensusDeferral[] = [];
  if (usage.appCalls + limits.callsPerCheck > limits.appCallsPerDay) deferrals.push("app-daily");
  const day = dayOf(limits, kept);
  if (usage.sellerChecks + kept >= (usage.sellerCalls < day.calls ? day.longChecks : day.checks))
    deferrals.push("seller-daily");
  if (intent === "scan" && usage.sinceScanSeconds !== null && usage.sinceScanSeconds < limits.cooldownSeconds)
    deferrals.push("seller-cooldown");
  return deferrals;
}
// The one a refusal names.
export function censusDeferral(
  usage: CensusUsage,
  intent: CensusIntent,
  limits: CensusLimits = censusLimits,
  kept = 0,
): CensusDeferral | null {
  return censusDeferrals(usage, intent, limits, kept)[0] ?? null;
}
