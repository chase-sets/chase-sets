import type { LegacyCensus } from "../../ebay-connection/domain/legacy-listings";
import type { EbayOffer } from "../../ebay-connection/domain/listing-matches";

/**
 * What one finished listing check says about the eBay listings that cards were added from. A listing that is neither
 * `live` nor `unclear` has sold or ended.
 */
export type OriginReading = Readonly<{ live: readonly string[]; unclear: readonly string[] }>;

/**
 * Null when the check did not read every listing of the seller: what it did not find may still be for sale.
 * `open` are listings eBay was asked to move and does not show yet.
 */
export function readOriginListings(
  offers: readonly EbayOffer[],
  census: LegacyCensus,
  open: readonly string[],
): OriginReading | null {
  if (census.status !== "complete") return null;
  const live = new Set<string>();
  const unclear = new Set(open);
  const offered = new Set<string>();
  for (const offer of offers) {
    offered.add(offer.listingId);
    if (offer.ended || offer.quantity === 0 || offer.blockers?.includes("sold-out")) continue;
    if (offer.quantity === null || offer.blockers?.includes("inactive")) unclear.add(offer.listingId);
    else live.add(offer.listingId);
  }
  for (const { listingId, items } of census.listings) {
    // The Inventory API is closer to the listing than the search, which can be behind.
    if (offered.has(listingId)) continue;
    if (items.some(({ quantity }) => quantity === null)) unclear.add(listingId);
    else if (items.some(({ quantity }) => quantity! > 0)) live.add(listingId);
  }
  return { live: [...live], unclear: [...unclear].filter((listingId) => !live.has(listingId)) };
}
