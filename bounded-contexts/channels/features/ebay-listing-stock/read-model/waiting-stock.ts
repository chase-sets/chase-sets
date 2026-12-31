import { oldStockSql } from "./store";

const kept = "EXISTS (SELECT 1 FROM channels_ebay_seller_bindings AS binding WHERE binding.current_connection_id = ";

/**
 * Finds a row while a pass of `channels.ebay-listing-stock` may have something to do, so a worker that asks it first can
 * leave out the pass otherwise. Its parameter says whether sellers may add their eBay listings to inventory: off, no list
 * is read. It may find one where the pass then does nothing, for what only the pass knows: the eBay environment it works
 * in. Every pass forgets old results and what belongs to a connection that ended. No index finds those, so they are looked
 * for in the first five seconds of every ten minutes.
 */
export const ebayListingStockWaitingSql = `SELECT 1 WHERE ${[
  "($1::boolean AND EXISTS (SELECT 1 FROM channels_ebay_stock_runs AS run" +
    " JOIN channels_connection_facts AS connection ON connection.connection_id = run.connection_id" +
    " AND connection.status = 'active' WHERE run.due_at <= now()))",
  "(extract(epoch FROM now())::bigint % 600 < 5" +
    ` AND (EXISTS (SELECT 1 FROM channels_ebay_stock_runs AS run WHERE NOT ${kept}run.connection_id))` +
    ` OR EXISTS (SELECT 1 FROM channels_ebay_listing_stock AS stock WHERE ${oldStockSql}` +
    ` OR NOT ${kept}stock.connection_id))))`,
].join(" OR ")}`;
