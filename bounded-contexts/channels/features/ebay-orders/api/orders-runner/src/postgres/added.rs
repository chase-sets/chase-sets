//! Orders of cards that were added from a listing at eBay, which nobody manages here
//! (`read-model/added-cards.ts`).
use super::{column, date, reads::Job, time};
use crate::orders::Line;
use chase_sets_inventory_channel_sale_recorder::postgres::Stop;
use chase_sets_projection_runner::postgres::{Error, Handler};
use std::collections::{HashMap, HashSet};

/// Stands for the SKU on the sale link of such a card. No real one is equal to it, because those
/// are hashes.
pub(crate) const ADDED: &str = "added";

/// Links a listing that a card was added from to that card once it sold. The link has always
/// been over and by itself asks the seller about each sale.
pub(crate) const LINK: &str = "INSERT INTO channels_ebay_sale_links
     (connection_id,external_listing_id,variation,account_id,listing_id,inventory_item_id,counted_from,sales_from,ended_at)
     SELECT stock.connection_id,stock.listing_id,$3,stock.account_id,CASE WHEN stock.status='added' THEN coalesce((SELECT max(here.listing_id)
  FROM channels_listing_publication_facts here WHERE here.inventory_item_id=stock.item_id
    AND here.account_id=stock.account_id AND here.listing_status<>'withdrawn' HAVING count(*)=1),stock.draft_id) END,stock.item_id,
       stock.updated_at-interval '86400 seconds',timestamptz '9999-12-31',timestamptz 'epoch'
     FROM channels_ebay_listing_stock stock
     JOIN channels_inventory_item_facts item ON item.item_id=stock.item_id AND item.account_id=stock.account_id
     WHERE stock.connection_id=$1 AND stock.account_id=$2 AND stock.status='added'
       AND EXISTS (SELECT 1 FROM unnest($4::text[],$5::timestamptz[]) line(listing_id,sold_at)
         WHERE line.listing_id=stock.listing_id AND line.sold_at>=stock.updated_at-interval '86400 seconds')
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links known
         WHERE known.connection_id=$1 AND known.external_listing_id=stock.listing_id)
     ON CONFLICT DO NOTHING";
/// The listings that only such a link knows.
pub(crate) const ONLY: &str = "SELECT external_listing_id AS id FROM channels_ebay_sale_links
     WHERE connection_id=$1 AND external_listing_id=ANY($2::text[])
     GROUP BY external_listing_id HAVING bool_and(variation=$3)";
/// The added cards whose open sales account for all the stock there is now.
pub(crate) const COUNTED: &str = "WITH read AS (
       SELECT * FROM unnest($3::text[],$4::text[],$5::text[],$6::integer[],$7::timestamptz[])
         line(listing_id,order_id,line_item_id,quantity,sold_at)
     ), open AS (
       SELECT read.listing_id,read.quantity,read.sold_at FROM read WHERE NOT EXISTS (
         SELECT 1 FROM channels_ebay_order_lines done WHERE done.connection_id=$1 AND done.order_id=read.order_id
           AND done.line_item_id=read.line_item_id AND (done.state='recorded' OR done.checked_at IS NOT NULL))
       UNION ALL SELECT line.external_listing_id,line.quantity,line.sold_at FROM channels_ebay_order_lines line
         WHERE line.connection_id=$1 AND line.external_listing_id=ANY($3::text[]) AND line.state<>'recorded'
           AND line.checked_at IS NULL AND NOT line.cancelled
           AND NOT EXISTS (SELECT 1 FROM read WHERE read.order_id=line.order_id AND read.line_item_id=line.line_item_id)
     )
     SELECT link.external_listing_id AS id,link.counted_from+interval '86400 seconds' AS added_at FROM channels_ebay_sale_links link
     JOIN channels_inventory_item_facts item ON item.item_id=link.inventory_item_id AND item.account_id=link.account_id
     WHERE link.connection_id=$1 AND link.variation=$2 AND link.external_listing_id=ANY($3::text[])
       AND item.total_quantity=(SELECT CASE WHEN count(*)=count(open.quantity) THEN sum(open.quantity) END FROM open
         WHERE open.listing_id=link.external_listing_id AND open.sold_at>=link.counted_from+interval '86400 seconds')
       AND NOT EXISTS (SELECT 1 FROM channels_ebay_order_lines asked WHERE asked.connection_id=$1
         AND asked.external_listing_id=link.external_listing_id AND asked.state='in-check' AND asked.checked_at IS NULL)";

/// Any sale of a listing that a card was added from says that the card sold, unless the listing is
/// managed here, the seller answered or a check saw it for sale since.
pub(crate) const SOLD_THERE: &str = "UPDATE channels_ebay_card_origins origin SET sold_at=sale.sold_at,
       missing_at=CASE WHEN coalesce(origin.confirmed_at,origin.missing_at)>=sale.sold_at THEN origin.missing_at ELSE greatest(now(),sale.sold_at) END,
       confirmed_at=CASE WHEN origin.confirmed_at>=sale.sold_at THEN origin.confirmed_at END,
       retry_at=now(),attempts=0
     FROM (SELECT listing_id,max(sold_at) AS sold_at FROM unnest($2::text[],$3::timestamptz[]) line(listing_id,sold_at)
       GROUP BY listing_id) sale
     WHERE origin.binding_id=$1 AND origin.external_listing_id=sale.listing_id AND NOT EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'added')
       AND (origin.sold_at IS NULL OR origin.sold_at<sale.sold_at)
       AND (origin.seen_at IS NULL OR origin.seen_at-make_interval(secs => $4)<sale.sold_at)";
/// How many seconds eBay's search may still show a listing that sold (`searchLagSeconds`).
pub(crate) const LAG: f64 = 3600.0;

/// Names the added card on the lines that sold one, whatever SKU eBay gives, and links it here
/// first where nothing links its listing yet. A listing managed here goes by its SKU. A card
/// whose stock is not known here yet waits for the next read (`nameSoldCards`).
pub(super) async fn name(handler: &Handler<'_>, job: &Job, lines: &mut [Line]) -> Result<(), Stop> {
    let sold = || lines.iter().filter(|line| !line.cancelled);
    let (connection, account) = (&job.connection, &job.account);
    let listings: Vec<&str> = sold().map(|line| line.listing.as_str()).collect();
    if !listings.is_empty() {
        let times = sold().map(|line| date(line.sold_at));
        let times = times.collect::<Result<Vec<_>, _>>()?;
        handler
            .run(LINK, &[connection, account, &ADDED, &listings, &times])
            .await?;
    }
    let all: HashSet<&str> = lines.iter().map(|line| line.listing.as_str()).collect();
    let all: Vec<&str> = all.into_iter().collect();
    let rows = handler.rows(ONLY, &[connection, &all, &ADDED]).await?;
    let added = rows
        .iter()
        .map(|row| column(row, 0))
        .collect::<Result<HashSet<String>, Error>>()?;
    for line in lines
        .iter_mut()
        .filter(|line| added.contains(&line.listing))
    {
        line.variation = Some(ADDED.to_owned());
    }
    Ok(())
}

/// Takes down when the cards these listings became sold at eBay (`recordOriginSales`).
pub(super) async fn sold(handler: &Handler<'_>, job: &Job, lines: &[Line]) -> Result<(), Stop> {
    let sold = || lines.iter().filter(|line| !line.cancelled);
    let listings: Vec<&str> = sold().map(|line| line.listing.as_str()).collect();
    if listings.is_empty() {
        return Ok(());
    }
    let times = sold().map(|line| date(line.sold_at));
    let times = times.collect::<Result<Vec<_>, _>>()?;
    handler
        .run(SOLD_THERE, &[&job.binding, &listings, &times, &LAG])
        .await?;
    Ok(())
}

/// When each card was added whose sales since then are recorded without asking. With any other
/// stock than what the open sales come to, somebody may have counted one already, so the seller
/// is asked, and also while an earlier question about the card is open (`findCountedCards`).
pub(super) async fn counted(
    handler: &Handler<'_>,
    job: &Job,
    lines: &[Line],
) -> Result<HashMap<String, i64>, Stop> {
    let cards: Vec<&Line> = lines
        .iter()
        .filter(|line| line.variation.as_deref() == Some(ADDED))
        .collect();
    if cards.is_empty() {
        return Ok(HashMap::new());
    }
    let texts = |of: fn(&Line) -> &str| cards.iter().map(|line| of(line)).collect::<Vec<_>>();
    let quantities = cards.iter().map(|line| match line.cancelled {
        true => Some(0),
        false => line.quantity,
    });
    let times = cards.iter().map(|line| date(line.sold_at));
    let rows = handler
        .rows(
            COUNTED,
            &[
                &job.connection,
                &ADDED,
                &texts(|line| &line.listing),
                &texts(|line| &line.order),
                &texts(|line| &line.item),
                &quantities.collect::<Vec<Option<i32>>>(),
                &times.collect::<Result<Vec<_>, _>>()?,
            ],
        )
        .await?;
    let card = |row| Ok((column(row, 0)?, time(row, 1)?));
    rows.iter().map(card).collect()
}
