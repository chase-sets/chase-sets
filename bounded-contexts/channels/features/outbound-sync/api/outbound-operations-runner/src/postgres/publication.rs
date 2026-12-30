//! What an attempt on an eBay listing reads and keeps here
//! (`ebay-publication/read-model/store.ts` and `quantityFor`).
use super::{Bind, count, number, required, rows, text, time};
use crate::attempt::{Left, Managed};
use crate::stock::{Ledger, RECHECK, Unexplained, weigh};
use chase_sets_projection_runner::postgres::{Error, Handler};
use serde_json::Value;

pub(crate) const MANAGED: &str = r#"SELECT sale.connection_id AS "connectionId",sale.account_id AS "accountId",sale.listing_id AS "listingId",
       sale.external_listing_id AS "externalListingId",link.external_offer_id AS "externalOfferId",sale.variation
     FROM channels_channel_listing_links link JOIN channels_ebay_sale_links sale ON sale.connection_id=link.connection_id
       AND sale.external_listing_id=link.external_listing_id AND sale.listing_id=link.listing_id AND sale.ended_at IS NULL
     WHERE link.connection_id=$1 AND link.channel_listing_id=$2 AND link.external_offer_id IS NOT NULL"#;
pub(crate) const LEFT: &str = r#"SELECT item.total_quantity<=(SELECT coalesce(sum(hold.quantity),0) FROM channels_inventory_hold_facts hold
         WHERE hold.item_id=item.item_id AND hold.status='active') AS gone
     FROM channels_listing_publication_facts listing
     JOIN channels_inventory_item_facts item ON item.item_id=listing.inventory_item_id
       AND item.account_id=listing.account_id
     WHERE listing.listing_id=$1 AND listing.account_id=$2"#;
pub(crate) const SALE_LINK: &str = r#"SELECT sold_base,unexplained,unexplained_since,coalesce(sold_from,sales_from) AS sold_from,now() AS now
       FROM channels_ebay_sale_links
       WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND ended_at IS NULL FOR UPDATE"#;
pub(crate) const ORDER_LINES: &str = r#"SELECT coalesce(sum(quantity) FILTER (WHERE later AND dealt_with AND variation IS NOT NULL),0)::int AS counted,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE later AND NOT dealt_with),0)::int AS open,
         coalesce(sum(coalesce(quantity,1)) FILTER (WHERE NOT later AND NOT dealt_with),0)::int AS earlier
       FROM (SELECT quantity,variation,sold_at>=$4 AS later,checked_at IS NOT NULL OR state='recorded' AS dealt_with
         FROM channels_ebay_order_lines WHERE connection_id=$1 AND external_listing_id=$2
           AND (variation=$3 OR variation IS NULL) AND NOT cancelled) line"#;
pub(crate) const KEEP: &str = r#"UPDATE channels_ebay_sale_links SET sold_base=$4,unexplained=$5,unexplained_since=$6,
         check_due_at=CASE WHEN $7 THEN now()+make_interval(secs=>$8) END
       WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3"#;

/// `readManagedEbayListing`. None unless the seller manages exactly one such listing here.
pub async fn managed(
    handler: &Handler<'_>,
    connection: &str,
    channel_listing: &str,
) -> Result<Option<Managed>, Error> {
    let named = [Bind::text(connection), Bind::text(channel_listing)];
    let found = rows(handler, MANAGED, &named).await?;
    let [row] = found.as_slice() else {
        return Ok(None);
    };
    Ok(Some(Managed {
        connection: required(row, "connectionId")?,
        account: required(row, "accountId")?,
        listing: required(row, "listingId")?,
        external_listing: required(row, "externalListingId")?,
        external_offer: required(row, "externalOfferId")?,
        variation: required(row, "variation")?,
    }))
}

/// `readEbayListingStock`: also counts what the seller keeps off this channel.
pub async fn left(handler: &Handler<'_>, listing: &Managed) -> Result<Left, Error> {
    let named = [Bind::text(&listing.listing), Bind::text(&listing.account)];
    let found = rows(handler, LEFT, &named).await?;
    let Some(row) = found.first() else {
        return Ok(Left::Unknown);
    };
    match row["gone"].as_bool().ok_or(Error::State)? {
        true => Ok(Left::Gone),
        false => Ok(Left::InStock),
    }
}

/// What eBay sold of a listing that Chase Sets' own count still includes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unread {
    pub units: i64,
    /// `Weighed::known`
    pub known: bool,
}

/// `recordEbaySoldCount`: compares eBay's count with the orders read so far and keeps
/// what is still open. None for a listing no longer managed here.
pub async fn sold(
    handler: &Handler<'_>,
    listing: &Managed,
    sold: Option<i64>,
) -> Result<Option<Unread>, Error> {
    let [connection, external, variation] = [
        &listing.connection,
        &listing.external_listing,
        &listing.variation,
    ]
    .map(Bind::text);
    let identity = [connection.clone(), external.clone(), variation.clone()];
    let found = rows(handler, SALE_LINK, &identity).await?;
    let Some(row) = found.first() else {
        return Ok(None);
    };
    let unexplained = match (&row["unexplained"], text(row, "unexplained_since")?) {
        (Value::Null, _) | (_, None) => None,
        (_, Some(since)) => Some(Unexplained {
            quantity: number(row, "unexplained")?,
            since: time::millis(&since)?,
        }),
    };
    let from = Bind::text(required(row, "sold_from")?);
    let binds = [
        connection.clone(),
        external.clone(),
        variation.clone(),
        from,
    ];
    let lines = rows(handler, ORDER_LINES, &binds).await?;
    let line = lines.first().ok_or(Error::State)?;
    let ledger = Ledger {
        base: number(row, "sold_base")?,
        counted: number(line, "counted")?,
        open: number(line, "open")?,
        unexplained,
    };
    let weighed = weigh(ledger, sold, time::millis(&required(row, "now")?)?);
    // An earlier sale the seller still has to answer is in the base already, and is held
    // back as well.
    let units = weighed.unread + number(line, "earlier")?;
    let since = weighed.ledger.unexplained;
    let kept = [
        connection,
        external,
        variation,
        Bind::int(weighed.ledger.base),
        since.map_or(Bind::null(), |since| Bind::int(since.quantity)),
        match since {
            Some(since) => Bind::text(time::iso(since.since)?),
            None => Bind::null(),
        },
        Bind::flag(units > 0 || !weighed.known),
        Bind::int(RECHECK / 1_000),
    ];
    count(handler, KEEP, &kept).await?;
    Ok(Some(Unread {
        units,
        known: weighed.known,
    }))
}
