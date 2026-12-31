import { oldPhotosSql } from "./store";

const none = (table: string, condition: string) => `NOT EXISTS (SELECT 1 FROM ${table} WHERE ${condition})`;

/**
 * Finds a row while a pass of `channels.ebay-listing-photos` may have something to do, so a worker that asks it first can
 * leave out the pass otherwise. Its parameter says whether sellers may bring the photos of their eBay listings: off, none
 * is read. A pass leaves cards held when it has no time for all of their photos, and the next one goes on with them, so a
 * card that is held is found before it is due. It may find one where the pass then does nothing, for what only the pass
 * knows: the eBay environment it works in and which cards its own process holds. A pass also forgets old results and what
 * belongs to a connection or a card that is gone. No index finds those, so they are looked for in the first five seconds
 * of every ten minutes.
 */
export const ebayListingPhotosWaitingSql = `SELECT 1 WHERE ${[
  "($1::boolean AND EXISTS (SELECT 1 FROM channels_ebay_listing_photos AS photos" +
    " LEFT JOIN channels_ebay_listing_stock AS stock ON stock.connection_id = photos.connection_id" +
    " AND stock.listing_id = photos.listing_id AND stock.account_id = photos.account_id AND stock.status = 'added'" +
    " JOIN channels_connection_facts AS connection ON connection.connection_id = photos.connection_id" +
    " AND connection.status = 'active'" +
    " WHERE photos.due_at IS NOT NULL AND (photos.due_at <= now() OR photos.lease_id IS NOT NULL)" +
    " AND coalesce(stock.draft_id, photos.draft_id) IS NOT NULL))",
  "(extract(epoch FROM now())::bigint % 600 < 5" +
    ` AND EXISTS (SELECT 1 FROM channels_ebay_listing_photos AS photos WHERE ${oldPhotosSql}` +
    ` OR ${none("channels_ebay_seller_bindings AS binding", "binding.current_connection_id = photos.connection_id")}` +
    ` OR (photos.draft_id IS NULL AND ${none("channels_ebay_listing_stock AS stock", "stock.connection_id = photos.connection_id AND stock.listing_id = photos.listing_id")})))`,
].join(" OR ")}`;
