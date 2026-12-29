import { oldLabelSql } from "./store";

const kept = "EXISTS (SELECT 1 FROM channels_ebay_seller_bindings AS binding WHERE binding.current_connection_id = ";
const works = (connection: string) =>
  `JOIN channels_connection_facts AS connection ON connection.connection_id = ${connection} AND connection.status = 'active'`;

/**
 * Finds a row while a pass of `channels.ebay-listing-labels` may have something to do, so a worker that asks it first
 * can leave out the pass otherwise. Its parameter says whether labels are turned on: off, only files eBay already has are
 * followed. It may find one where the pass then does nothing, for what only the pass knows: the eBay environment it works
 * in. Every pass forgets old results and what belongs to a connection that ended. No index finds those, so they are looked
 * for in the first five seconds of every ten minutes.
 */
export const ebayListingLabelsWaitingSql = `SELECT 1 WHERE ${[
  `EXISTS (SELECT 1 FROM channels_ebay_label_runs AS run ${works("run.connection_id")}` +
    " WHERE run.due_at <= now() AND ($1::boolean OR run.stage = 'sent'))",
  `EXISTS (SELECT 1 FROM channels_ebay_listing_labels AS label ${works("label.connection_id")}` +
    " WHERE label.look_at <= now())",
  "(extract(epoch FROM now())::bigint % 600 < 5" +
    ` AND (EXISTS (SELECT 1 FROM channels_ebay_label_runs AS run WHERE NOT ${kept}run.connection_id))` +
    ` OR EXISTS (SELECT 1 FROM channels_ebay_listing_labels AS label WHERE ${oldLabelSql}` +
    ` OR NOT ${kept}label.connection_id))))`,
].join(" OR ")}`;
