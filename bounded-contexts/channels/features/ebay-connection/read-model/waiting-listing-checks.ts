/**
 * Finds a row while a pass of `channels.ebay-listing-checks` may have something to do, so a worker that asks it first
 * can leave out the pass otherwise. It may find one where the pass then does nothing, for what only the pass knows: the
 * eBay environment it works in. It must never miss one.
 */
export const ebayListingChecksWaitingSql = `SELECT 1 WHERE ${[
  "SELECT 1 FROM channels_ebay_listing_checks WHERE state = 'checking' AND due_at <= now()",
  "SELECT 1 FROM channels_ebay_new_listings AS queued JOIN channels_connection_facts AS connection" +
    " ON connection.connection_id = queued.connection_id AND connection.status = 'active'" +
    " WHERE queued.due_at <= now()",
]
  .map((question) => `EXISTS (${question})`)
  .join(" OR ")}`;
