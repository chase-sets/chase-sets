//! Which eBay listing a card in stock was added from, and whether it may still sell there
//! (`ebay-card-origins/read-model/store.ts`).
use crate::origins::Reading;
use chase_sets_projection_runner::postgres::{Error, Handler};
use chrono::{DateTime, Utc};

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
pub(crate) const ADDED: &str = concat!(
    "INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at,managed_at)
  SELECT stock.account_id,stock.item_id,binding.binding_id,stock.listing_id,stock.updated_at,CASE WHEN ",
    managed!(),
    " THEN now() END
  FROM channels_ebay_listing_stock stock CROSS JOIN LATERAL (SELECT stock.account_id,stock.item_id) origin
  JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=stock.connection_id
    AND binding.account_id=stock.account_id AND binding.subject_fingerprint IS NOT NULL
  WHERE stock.status='added' AND ($1::text IS NULL OR stock.account_id=$1) ON CONFLICT DO NOTHING"
);
/// A check says nothing of a card that was added, or that the seller looked at, since it began. Nor
/// of one that is found soon after a sale: the search can still show that.
pub(crate) const FOUND: &str = concat!(
    "UPDATE channels_ebay_card_origins origin SET
       seen_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN $4 ELSE seen_at END,
       missing_at=CASE WHEN external_listing_id=ANY($2::text[]) THEN CASE WHEN missing_at>=$4 THEN missing_at END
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
pub const TO_ADD: &str = "INSERT INTO channels_ebay_card_origins(account_id,item_id,binding_id,external_listing_id,added_at)
     SELECT $1,$3,binding_id,$4,now() FROM channels_ebay_seller_bindings
     WHERE current_connection_id=$2 AND account_id=$1 AND subject_fingerprint IS NOT NULL
     ON CONFLICT (account_id,item_id) DO UPDATE SET item_id=EXCLUDED.item_id RETURNING item_id";

/// How many seconds the search may still show a listing that sold (`searchLagSeconds`).
pub(crate) const LAG: f64 = 3600.0;

/// Keeps what a finished check read, in the transaction that finishes it. It comes after every
/// change of order reads and sale links, the order in which orders are saved.
pub(crate) async fn found(
    handler: &Handler<'_>,
    account: &str,
    binding: &str,
    reading: Option<&Reading>,
    started: DateTime<Utc>,
) -> Result<(), Error> {
    handler.run(ADDED, &[&account]).await?;
    if let Some(Reading { live, unclear }) = reading {
        handler
            .run(FOUND, &[&binding, live, unclear, &started, &LAG])
            .await?;
    }
    Ok(())
}

/// Notes which listing a card comes from before it is added, so it is never in stock without this.
/// False when the connection has ended (`rememberCardToAdd`).
pub async fn to_add(
    handler: &Handler<'_>,
    [account, connection, item, listing]: [&str; 4],
) -> Result<bool, Error> {
    let noted = handler
        .rows(TO_ADD, &[&account, &connection, &item, &listing])
        .await?;
    Ok(!noted.is_empty())
}
