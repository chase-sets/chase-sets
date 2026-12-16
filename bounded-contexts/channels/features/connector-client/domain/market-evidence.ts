import type { Listing } from "@chase-sets/tcgplayer-market-observations";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
// Seller-private market evidence leaves the seller's browser without any seller identity.
// The seller's own listings are removed first, so the remaining sellers are numbered as
// competitors only and the seller's own asks can never feed their own market price.

export type ObservedListing = Readonly<{
  sellerKey: string;
  condition: string;
  printing: string;
  language: string;
  price: string;
  sellerShippingPrice: string;
}>;

/**
 * Drops every listing by the signed-in seller, then numbers the other sellers in the
 * order they first appear. The numbers mean nothing outside this one read.
 */
export function anonymizeListingsExcludingSeller(
  listings: readonly ObservedListing[],
  ownSellerKey: string,
): Listing[] {
  const own = ownSellerKey.trim().toLowerCase();
  // Without the seller's own key nothing can be excluded, so nothing is sent.
  if (!own) throw new Error("market-evidence-seller-unknown");
  const ordinals = new Map<string, number>();
  const rows: Listing[] = [];
  for (const listing of listings) {
    // A listing whose seller cannot be told apart could be the seller's own ask.
    const sellerKey = listing.sellerKey.trim().toLowerCase();
    if (!sellerKey) throw new Error("market-evidence-listing-unattributed");
    if (sellerKey === own) continue;
    let sellerOrdinal = ordinals.get(sellerKey);
    if (sellerOrdinal === undefined) {
      sellerOrdinal = ordinals.size + 1;
      ordinals.set(sellerKey, sellerOrdinal);
    }
    rows.push({
      sellerOrdinal,
      condition: listing.condition,
      printing: listing.printing,
      language: listing.language,
      price: listing.price,
      sellerShippingPrice: listing.sellerShippingPrice,
    });
  }
  return rows;
}

/** The same connection-salted digest the order history reader reports for the signed-in seller. */
export async function marketEvidenceSellerDigest(connectionId: string, sellerKey: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify([connectionId, sellerKey])),
  );
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
