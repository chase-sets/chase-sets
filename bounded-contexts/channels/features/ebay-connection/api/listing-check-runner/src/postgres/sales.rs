//! Counting what a listing sells on eBay (`startEbayListingSales`, `endEbayListingSales`).
use crate::matching::Link;
use chase_sets_channels_observation_retry_runner::postgres::{Scope, reconcile_attention};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler},
};
use chrono::{DateTime, Utc};

/// The read row is always locked before lines.
pub(crate) const READS: &str =
    "INSERT INTO channels_ebay_order_reads(connection_id,account_id) VALUES($1,$2)
     ON CONFLICT(connection_id) DO UPDATE SET due_at=least(channels_ebay_order_reads.due_at,now())";
pub(crate) const START: &str = "INSERT INTO channels_ebay_sale_links
     (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from,sold_base)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT(connection_id,external_listing_id,variation) DO UPDATE SET account_id=EXCLUDED.account_id,
     listing_id=EXCLUDED.listing_id,inventory_item_id=EXCLUDED.inventory_item_id,counted_from=EXCLUDED.counted_from,
     sales_from=EXCLUDED.sales_from,sold_base=EXCLUDED.sold_base,sold_from=NULL,unexplained=NULL,unexplained_since=NULL,
     check_due_at=NULL,ended_at=NULL";
/// The seller just confirmed a count that already includes older sales nobody recorded.
pub(crate) const SETTLED: &str = "DELETE FROM channels_ebay_order_lines WHERE connection_id=$1 AND external_listing_id=$2
     AND (variation IN ($3,'added') OR variation IS NULL) AND sold_at<$4 AND state NOT IN ('recording','recorded') RETURNING order_id";
pub(crate) const END: &str = "UPDATE channels_ebay_sale_links SET ended_at=now()
     WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND ended_at IS NULL";

/// From when a listing's sales count.
pub(crate) struct Since {
    pub counted: DateTime<Utc>,
    pub sales: DateTime<Utc>,
    /// What eBay said this listing had sold before.
    pub sold: i64,
    pub now: DateTime<Utc>,
}

/// Records from now on what a listing sells. Runs with the change that makes it managed.
pub(crate) async fn start(
    handler: &Handler<'_>,
    account: &str,
    link: &Link,
    since: &Since,
) -> Result<(), Error> {
    let connection = &link.connection_id;
    handler.run(READS, &[connection, &account]).await?;
    let (listing, variation) = (&link.external_listing_id, &link.variation);
    let sold = i32::try_from(since.sold).map_err(|_| Error::State)?;
    handler
        .run(
            START,
            &[
                connection,
                listing,
                variation,
                &account,
                &link.listing_id,
                &link.inventory_item_id,
                &since.counted,
                &since.sales,
                &sold,
            ],
        )
        .await?;
    let settled = handler
        .rows(SETTLED, &[connection, listing, variation, &since.counted])
        .await?;
    let orders = settled.iter().map(|row| row.try_get(0));
    let mut orders: Vec<String> = orders.collect::<Result<_, _>>().map_err(|_| Error::State)?;
    js::sort(&mut orders);
    orders.dedup();
    let scope = Scope {
        account,
        connection,
        now: since.now,
    };
    for order in &orders {
        reconcile_attention(handler, &scope, order).await?;
    }
    Ok(())
}

/// The listing is gone from eBay. Sales made before it ended are still read.
pub async fn end(handler: &Handler<'_>, link: &Link) -> Result<(), Error> {
    let gone = [
        &link.connection_id,
        &link.external_listing_id,
        &link.variation,
    ];
    handler.run(END, &[gone[0], gone[1], gone[2]]).await?;
    Ok(())
}
