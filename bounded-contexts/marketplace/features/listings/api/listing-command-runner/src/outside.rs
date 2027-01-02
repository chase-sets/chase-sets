//! Whether an item may still sell in a listing outside Chase Sets, which Channels knows
//! (`isListedElsewhere`).

/// The context whose database says it.
pub const CONTEXT: &str = "channels";
/// The words of the refusal.
pub const ELSEWHERE: &str = "The item may sell in an outside listing.";
/// `cardMayGoOnSale`: finds a row where the account (`$1`) may not put the item (`$2`) on
/// sale. It was added from an eBay listing that is not managed here, and its seller has not
/// said that the card is still there.
pub const LISTED: &str = "SELECT 1 FROM channels_ebay_card_origins origin
     WHERE origin.account_id=$1 AND origin.item_id=$2 AND NOT (origin.confirmed_at IS NOT NULL OR EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'added'))";
