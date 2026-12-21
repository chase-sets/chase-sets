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
  | Readonly<{ status: "needs-access" }>;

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
  | "duplicate";

// Moves at most this many listings per confirmation (five per eBay request).
export const maximumAdoptions = 25;
export const adoptionBatch = 5;

// eBay moves only fixed-price listings whose every item has a SKU. Chase Sets
// links one offer to one physical item, so it moves single-item US listings
// it could then manage: a lot or a multi-variation listing stays on eBay.
export function legacyBlocker(listing: EbayLegacyListing): Exclude<LegacyBlocker, "duplicate"> | null {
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
