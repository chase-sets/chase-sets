import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { EBAY_PRICES_MAY_FOLLOW_OTHER_SITES } from "@chase-sets/primitives/channel-price-rules";
import { addedCardVariation } from "../../ebay-orders/read-model/added-cards";

export type ListingAsked = Readonly<{ listingId: string; inventoryItemId: string | null }>;

/**
 * Which of a seller's listings are, or may be, for sale on eBay as well: eBay listings Chase Sets manages, ones waiting
 * to be created, and cards added from an eBay listing that may still sell there. It reads only what is never rebuilt,
 * so a rebuild can't make a listing look as if it weren't on eBay. A listing without an inventory item can't be looked
 * up, so it counts as being there while the seller has eBay connected.
 */
export async function readListingsOnEbay(
  db: PgQueryable,
  input: Readonly<{ accountId: string; listings: readonly ListingAsked[] }>,
): Promise<ReadonlySet<string>> {
  if (input.listings.length === 0) return new Set();
  const { rows } = await db.query<{ listing_id: string }>(
    `SELECT asked.listing_id FROM unnest($2::text[],$3::text[]) AS asked(listing_id,item_id)
     WHERE EXISTS (SELECT 1 FROM channels_ebay_sale_links AS managed WHERE managed.account_id=$1
         AND managed.inventory_item_id=asked.item_id AND managed.variation<>'${addedCardVariation}'
         AND managed.ended_at IS NULL)
       OR EXISTS (SELECT 1 FROM channels_ebay_new_listings AS waiting WHERE waiting.account_id=$1
         AND waiting.listing_id=asked.listing_id AND (waiting.due_at IS NOT NULL OR waiting.publishing_at IS NOT NULL))
       OR EXISTS (SELECT 1 FROM channels_ebay_card_origins AS origin WHERE origin.account_id=$1
         AND origin.item_id=asked.item_id AND origin.missing_at IS NULL AND origin.confirmed_at IS NULL)
       OR (asked.item_id IS NULL AND EXISTS (SELECT 1 FROM channels_ebay_seller_bindings AS binding
         WHERE binding.account_id=$1 AND binding.current_connection_id IS NOT NULL))`,
    [
      input.accountId,
      input.listings.map(({ listingId }) => listingId),
      input.listings.map(({ inventoryItemId }) => inventoryItemId),
    ],
  );
  return new Set(rows.map((row) => row.listing_id));
}

/**
 * The listings whose price may not follow another site's: every one on eBay until eBay allows it, then none. Bound to
 * Channels' database by the host that gives it to Pricing.
 */
export const createListingsKeptForEbayReader =
  (db: PgQueryable, allowed: boolean = EBAY_PRICES_MAY_FOLLOW_OTHER_SITES) =>
  async (input: Parameters<typeof readListingsOnEbay>[1]): Promise<ReadonlySet<string>> =>
    allowed ? new Set() : readListingsOnEbay(db, input);
