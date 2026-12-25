import type { PgQueryable } from "@chase-sets/event-core-postgres";

const LISTING_STREAM_PREFIX = "marketplace.listing-";

/**
 * Every Listing creation for a set of stock items, served by `marketplace_listing_created_item_idx`. The payload
 * expression is the one the native supply runners search by, so the one index serves both.
 */
export const LISTINGS_CREATED_FOR_ITEMS_SQL = `SELECT payload->>'inventoryItemId' AS inventory_item_id, stream_id
     FROM event_store_events
     WHERE event_type = 'marketplace.listing.created'
       AND starts_with(stream_id, '${LISTING_STREAM_PREFIX}')
       AND payload->'inventoryItemId' = ANY($1::jsonb[])`;

/**
 * The ids of every Listing ever created for each item, sorted, with an empty answer for an item that has none.
 *
 * This reads what is committed and does not wait for appends in flight. A caller that decides from the answer must
 * load the item's capacity stream first and append to it at that version: every creation writes that stream in the
 * same transaction, so one this read could not see yet makes the append conflict.
 */
export async function readListingIdsCreatedForItems(
  db: PgQueryable,
  inventoryItemIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const found = new Map(inventoryItemIds.map((inventoryItemId) => [inventoryItemId, new Set<string>()]));
  if (found.size === 0) return new Map();
  const { rows } = await db.query<{ inventory_item_id: string; stream_id: string }>(LISTINGS_CREATED_FOR_ITEMS_SQL, [
    [...found.keys()].map((inventoryItemId) => JSON.stringify(inventoryItemId)),
  ]);
  for (const row of rows) found.get(row.inventory_item_id)?.add(row.stream_id.slice(LISTING_STREAM_PREFIX.length));
  return new Map([...found].map(([inventoryItemId, listingIds]) => [inventoryItemId, [...listingIds].sort()]));
}
