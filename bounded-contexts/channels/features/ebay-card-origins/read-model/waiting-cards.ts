/**
 * Finds a row while there is any card that was added from an eBay listing, so a worker that asks it first can leave out
 * every pass of `channels.ebay-card-origins` until then. Which cards, sellers and old rows are due is the pass's to find:
 * a question that said so would ask about each card.
 */
export const ebayCardOriginsWaitingSql =
  "SELECT 1 WHERE EXISTS (SELECT 1 FROM channels_ebay_card_origins)" +
  " OR EXISTS (SELECT 1 FROM channels_ebay_listing_stock WHERE status = 'added')";
