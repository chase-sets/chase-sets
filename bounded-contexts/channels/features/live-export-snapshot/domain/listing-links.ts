/** One listing the seller has here, with the channel listing it manages. */
export type LinkableListing = Readonly<{
  listingId: string;
  inventoryItemId: string;
  productKey: string;
  status: string;
  externalListingId: string | null;
  publishState: string | null;
}>;
/** One row of the seller's newest Live export: the listing its SKU and condition name. */
export type LiveRow = Readonly<{ skuId: string; externalListingId: string }>;
export type ListingLinkChange = Readonly<{
  listingId: string;
  inventoryItemId: string;
  externalListingId: string | null;
  /** The SKU whose row this listing gives up to the one that replaced it. */
  handedOverSkuId?: string;
}>;

const notForSale = new Set(["draft", "withdrawn", "auto-unlisted"]);
/** A removal from the channel that has not finished: the listing still has to reach its own row. */
const stillSending = new Set(["pending", "published"]);

/**
 * Which TCGplayer listing each of the seller's listings should manage, as the changes from what they
 * manage now. A listing gets one only when a single SKU and a single listing are the same product.
 * Once linked it stays linked until its SKU turns out to be another product or the seller ignores it,
 * so an open question or an export without the SKU changes nothing. Changes that stop a listing
 * managing a row come first.
 *
 * `products` holds each settled SKU's product, or null for one the seller ignored.
 */
export function planListingLinks(
  input: Readonly<{
    rows: readonly LiveRow[];
    listings: readonly LinkableListing[];
    products: ReadonlyMap<string, string | null>;
    skuOf: (externalListingId: string) => string | null;
  }>,
): readonly ListingLinkChange[] {
  // A SKU listed under two conditions names no single row.
  const rowOf = new Map<string, string | null>();
  for (const row of input.rows) rowOf.set(row.skuId, rowOf.has(row.skuId) ? null : row.externalListingId);

  const next = new Map<string, string | null>();
  const holders = new Map<string, LinkableListing[]>();
  const handedOver = new Map<string, string>();
  for (const listing of input.listings) {
    const held = listing.externalListingId;
    const skuId = held === null ? null : input.skuOf(held);
    const product = skuId === null ? undefined : input.products.get(skuId);
    if (skuId === null || (product !== undefined && product !== listing.productKey)) {
      // An identity this cannot read is not one it may change.
      next.set(listing.listingId, held !== null && skuId === null ? held : null);
      continue;
    }
    next.set(listing.listingId, (product === undefined ? null : rowOf.get(skuId)) ?? held);
    holders.set(skuId, [...(holders.get(skuId) ?? []), listing]);
  }

  const skusFor = new Map<string, string[]>();
  for (const skuId of rowOf.keys()) {
    const product = input.products.get(skuId);
    if (product) skusFor.set(product, [...(skusFor.get(product) ?? []), skuId]);
  }
  const listingsFor = new Map<string, LinkableListing[]>();
  for (const listing of input.listings)
    if (!notForSale.has(listing.status))
      listingsFor.set(listing.productKey, [...(listingsFor.get(listing.productKey) ?? []), listing]);
  for (const [product, skuIds] of skusFor) {
    const listings = listingsFor.get(product) ?? [];
    const [listing, skuId] = [listings[0], skuIds[0]!];
    const row = rowOf.get(skuId);
    if (!listing || listings.length !== 1 || skuIds.length !== 1 || !row) continue;
    if (next.get(listing.listingId) !== null) continue;
    // Only a listing no longer for sale gives its row up to the one that is.
    const held = holders.get(skuId) ?? [];
    if (held.some((holder) => !notForSale.has(holder.status) || stillSending.has(holder.publishState ?? ""))) continue;
    for (const holder of held) {
      next.set(holder.listingId, null);
      handedOver.set(holder.listingId, skuId);
    }
    next.set(listing.listingId, row);
  }

  const changes = input.listings.flatMap(({ listingId, inventoryItemId, externalListingId }) => {
    const wanted = next.get(listingId) ?? null;
    if (wanted === externalListingId) return [];
    const handedOverSkuId = handedOver.get(listingId);
    return [{ listingId, inventoryItemId, externalListingId: wanted, ...(handedOverSkuId ? { handedOverSkuId } : {}) }];
  });
  return [
    ...changes.filter((change) => change.externalListingId === null),
    ...changes.filter((change) => change.externalListingId !== null),
  ];
}
