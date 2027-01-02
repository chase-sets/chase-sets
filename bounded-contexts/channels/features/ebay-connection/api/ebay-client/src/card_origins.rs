//! The statements that keep which eBay listing a card in stock was added from, and whether it may
//! still sell there (`ebay-card-origins/read-model/store.ts`).
use chase_sets_projection_runner::postgres::{Error, Handler};

/// A card's sales at eBay are counted here. A link that only records the orders of an added card
/// counts for nothing.
macro_rules! managed {
    () => {
        "EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'added')"
    };
}

/// Cards that came into stock before their listing was noted down first.
macro_rules! added {
    ($which:literal) => {
        concat!(
            "INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at,managed_at)
  SELECT stock.account_id,stock.item_id,binding.binding_id,stock.listing_id,stock.updated_at,CASE WHEN ",
            managed!(),
            " THEN now() END
  FROM channels_ebay_listing_stock stock CROSS JOIN LATERAL (SELECT stock.account_id,stock.item_id) origin
  JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=stock.connection_id
    AND binding.account_id=stock.account_id AND binding.subject_fingerprint IS NOT NULL
  WHERE stock.status='added' AND ",
            $which,
            " ON CONFLICT DO NOTHING"
        )
    };
}

/// An account's.
pub const ADDED: &str = added!("($1::text IS NULL OR stock.account_id=$1)");
/// A Connection's.
pub(crate) const ADDED_THERE: &str = added!("stock.connection_id=$1");
/// The cards whose sales at eBay are counted here for as long as the Connection lasts.
pub(crate) const MANAGED_THERE: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET managed_at=now() FROM channels_ebay_seller_bindings binding
     WHERE origin.managed_at IS NULL AND binding.binding_id=origin.binding_id AND binding.current_connection_id=$1
       AND ",
    managed!()
);

/// Keeps when the last complete reading of a seller's listings began. No row where one that began later
/// is kept already: this one then says nothing. The next daily look is a day away.
pub const LATEST: &str = "UPDATE channels_ebay_seller_bindings SET cards_read_at=$2,cards_check_due_at=now()+make_interval(secs => $3)
     WHERE binding_id=$1 AND (cards_read_at IS NULL OR cards_read_at<=$2) RETURNING binding_id";

/// A check says nothing of a card that was added, or that the seller looked at, since it began. Nor
/// of one that is found soon after a sale: the search can still show that.
pub const FOUND: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET
       seen_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN $4 ELSE seen_at END,
       missing_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN CASE WHEN missing_at>$4 THEN missing_at END
         WHEN ",
    managed!(),
    " THEN missing_at ELSE coalesce(missing_at,$4) END,
       managed_at=CASE WHEN ",
    managed!(),
    " THEN coalesce(managed_at,$4) END,
       confirmed_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN NULL ELSE confirmed_at END,
       retry_at=now(),attempts=0
     WHERE binding_id=$1 AND external_listing_id<>ALL($3::text[]) AND added_at<$4
       AND (confirmed_at IS NULL OR confirmed_at<$4)
       AND (external_listing_id<>ALL($2::text[]) OR sold_at IS NULL OR sold_at<$4-make_interval(secs => $5) OR ",
    managed!(),
    ")"
);
/// Notes which listing a card comes from before it is added, so it is never in stock without this.
pub const TO_ADD: &str = "INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
     SELECT $1,$3,binding_id,$4,now() FROM channels_ebay_seller_bindings
     WHERE current_connection_id=$2 AND account_id=$1 AND subject_fingerprint IS NOT NULL
     ON CONFLICT (account_id,item_id) DO UPDATE SET item_id=EXCLUDED.item_id RETURNING item_id";

/// Any sale of a listing that a card was added from says that the card sold, unless the listing is
/// managed here, the seller answered or a check saw it for sale since.
pub const SOLD: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET sold_at=sale.sold_at,
       missing_at=CASE WHEN coalesce(origin.confirmed_at,origin.missing_at)>=sale.sold_at THEN origin.missing_at ELSE greatest(now(),sale.sold_at) END,
       confirmed_at=CASE WHEN origin.confirmed_at>=sale.sold_at THEN origin.confirmed_at END,
       retry_at=now(),attempts=0
     FROM (SELECT listing_id,max(sold_at) AS sold_at FROM unnest($2::text[],$3::timestamptz[]) line(listing_id,sold_at)
       GROUP BY listing_id) sale
     WHERE origin.binding_id=$1 AND origin.external_listing_id=sale.listing_id AND NOT ",
    managed!(),
    "
       AND (origin.sold_at IS NULL OR origin.sold_at<sale.sold_at)
       AND (origin.seen_at IS NULL OR origin.seen_at-make_interval(secs => $4)<sale.sold_at)"
);

/// How many seconds the search may still show a listing that sold (`searchLagSeconds`).
pub const LAG: f64 = 3600.0;
/// `daySeconds`
pub const DAY: f64 = 86_400.0;

/// Keeps what a disconnect is about to forget: which cards came from that account at eBay, and
/// which of them were managed (`rememberCardsOfConnection`).
pub(crate) async fn keep(handler: &Handler<'_>, connection: &str) -> Result<(), Error> {
    handler.run(ADDED_THERE, &[&connection]).await?;
    handler.run(MANAGED_THERE, &[&connection]).await?;
    Ok(())
}
