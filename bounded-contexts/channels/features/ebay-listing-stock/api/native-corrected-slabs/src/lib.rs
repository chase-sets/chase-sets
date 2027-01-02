//! Where else a graded card is for sale, for a seller who corrects its company, grade or certification number:
//! `corrected-slabs.ts`. The card becomes another inventory item then. README.md says what a caller relies on.

use chase_sets_channels_ebay::card_origins::ADDED;
use chase_sets_event_store::{DbError, Param, Pool, Row, Session, ToSql, Type, column};
use chase_sets_projection_runner::js;
use unicode_normalization::UnicodeNormalization;

/// `managedSql`: a card's sales at eBay are counted here.
macro_rules! managed {
    () => {
        "EXISTS (SELECT 1 FROM channels_ebay_sale_links managed
  WHERE managed.account_id=origin.account_id AND managed.inventory_item_id=origin.item_id
    AND managed.variation<>'added')"
    };
}
/// `ebayOrderCheckReasonSql("line")`: why the seller should look at a line.
macro_rules! reason {
    () => {
        "CASE
  WHEN line.checked_at IS NOT NULL THEN NULL
  WHEN line.state IN ('unmapped','refused','in-check') THEN line.state
  WHEN line.state='recorded' AND line.detail='refunded' THEN 'refunded'
  WHEN line.state='recorded' AND line.cancelled THEN 'cancelled'
  WHEN line.state='recorded' AND line.detail='quantity-changed' THEN 'quantity-changed' END"
    };
}
/// `addedFromSql`: listings these items were added from. One that came to be managed stays with its item.
macro_rules! from {
    () => {
        concat!(
            r#"origin.account_id=$1 AND origin.item_id=ANY($2::text[]) AND origin.status='added' AND NOT "#,
            managed!()
        )
    };
}

const BEHIND: &str = concat!(
    r#"SELECT EXISTS (SELECT 1 FROM channels_ebay_listing_stock origin WHERE "#,
    from!(),
    r#") AS behind"#
);
const CARD: &str = concat!(
    r#"WITH listing AS (
       SELECT listing_id FROM channels_listing_publication_facts WHERE account_id=$1 AND inventory_item_id=$2
       UNION SELECT unnest($3::text[])),
     link AS (
       SELECT link.*,connection.provider_key='ebay' AS ebay,connection.status='disconnected' AS over,
         link.external_listing_id IS NOT NULL AND link.publish_state<>'delisted' AS up
       FROM channels_channel_listing_links link JOIN listing USING(listing_id)
       JOIN channel_connections connection ON connection.connection_id=link.connection_id),
     sale AS (
       SELECT sale.*,sale.variation<>'added' AS managed,
         (SELECT link.updated_at FROM channels_channel_listing_links link WHERE link.connection_id=sale.connection_id
           AND link.listing_id=sale.listing_id AND link.publish_state='delisted') AS delisted_at
       FROM channels_ebay_sale_links sale WHERE sale.account_id=$1 AND sale.inventory_item_id=$2),
     stock AS (
       SELECT origin.connection_id,origin.listing_id,origin.listing->>'title' AS title FROM channels_ebay_listing_stock origin
       WHERE origin.account_id=$1 AND origin.item_id=$2 AND origin.status='added' AND NOT "#,
    managed!(),
    r#"),
     origin AS (
       SELECT origin.*,binding.current_connection_id,EXISTS (SELECT 1 FROM stock
           WHERE stock.connection_id=binding.current_connection_id AND stock.listing_id=origin.external_listing_id)
         AND origin.missing_at IS NULL AND origin.confirmed_at IS NULL AS own
       FROM channels_ebay_card_origins origin
       LEFT JOIN channels_ebay_seller_bindings binding ON binding.binding_id=origin.binding_id
       WHERE origin.account_id=$1 AND origin.item_id=$2),
     /* Listings that are over as far as we know, each with the eBay account to read. */
     past AS (
       SELECT binding.binding_id,coalesce(sale.ended_at,sale.delisted_at) AS since FROM sale
         LEFT JOIN channels_ebay_seller_bindings binding ON binding.current_connection_id=sale.connection_id
         WHERE sale.managed
       UNION ALL SELECT record.binding_id,record.disconnected_at FROM link
         LEFT JOIN channels_ebay_disconnect_records record ON record.connection_id=link.connection_id
         WHERE link.ebay AND link.over AND link.up
       UNION ALL SELECT origin.binding_id,origin.missing_at FROM origin WHERE NOT origin.own),
     needed AS (
       SELECT binding_id,since,false AS own,NULL::timestamptz AS seen_at FROM past
       UNION ALL SELECT binding_id,NULL,true,seen_at FROM origin WHERE own),
     reading AS (
       SELECT needed.own,binding.current_connection_id,listing_check.state,
         begun.at>now()-make_interval(secs => $4) AS recent,
         listing_check.state='complete' AND listing_check.result ? 'rows' AND NOT listing_check.result ? 'state'
           AND listing_check.result#>>'{legacy,census}'='complete'
           AND begun.at>coalesce(needed.since,'-infinity') AND begun.at>now()-make_interval(secs => $4)
           /* A reading that was not clear about the seller's own listing leaves it as it was seen before. */
           AND (NOT needed.own OR needed.seen_at>=date_trunc('milliseconds',begun.at)) AS read,
         CASE WHEN needed.own THEN found.same>1 OR (found.same=1 AND found.own_unnumbered) ELSE found.same>0 OR found.unclear>0
           OR coalesce(scan.payload->'heldItems' ? $2,false)
           OR EXISTS (SELECT 1 FROM jsonb_array_elements(scan.payload->'assigned') link
             WHERE link->>'inventoryItemId'=$2 AND NOT EXISTS (SELECT 1 FROM sale
               WHERE sale.managed AND sale.connection_id=link->>'connectionId' AND sale.variation=link->>'variation'
                 AND sale.external_listing_id=link->>'externalListingId' AND sale.ended_at IS NOT NULL)) END AS live
       FROM needed LEFT JOIN channels_ebay_seller_bindings binding ON binding.binding_id=needed.binding_id
       LEFT JOIN channels_ebay_listing_checks listing_check ON listing_check.binding_id=binding.binding_id
         AND listing_check.connection_id=binding.current_connection_id
       CROSS JOIN LATERAL (SELECT listing_check.deadline_at-interval '15 minutes' AS at) begun
       CROSS JOIN LATERAL (
         SELECT count(*) FILTER (WHERE seen->>'certificate'=ANY($5::text[])) AS same,
           /* Then the number is on another listing than the seller's own. */
           coalesce(bool_or(coalesce(seen->>'certificate','') !~ '[1-9]'
             AND EXISTS (SELECT 1 FROM stock WHERE stock.title=seen->>'title')),false) AS own_unnumbered,
           count(*) FILTER (WHERE NOT (
             (cardinality($5::text[])>0 AND coalesce(seen->>'certificate','') ~ '[1-9]')
             OR coalesce(seen->>'status','') IN ('managed','linked')
             OR (seen->>'match'='matched' AND seen->>'blocker' IS NULL) IS TRUE
             /* The seller said that it is none of their stock here. */
             OR (coalesce(seen->>'status',seen->>'match','')='unmatched' AND seen->>'leaveKey' IS NULL))) AS unclear
         FROM jsonb_array_elements(CASE WHEN listing_check.result ? 'rows'
           THEN (listing_check.result->'rows')||coalesce(listing_check.result#>'{legacy,rows}','[]') ELSE '[]' END) seen
         WHERE NOT seen ? 'ended') found
       LEFT JOIN LATERAL (SELECT event.payload FROM event_store_events event
         WHERE event.stream_id='channels.ebay-listing-scan-' || binding.binding_id AND event.for_account_id=$1
           AND event.event_type='channels.ebay-listing-scan.completed'
           AND event.payload->>'connectionId'=binding.current_connection_id
         ORDER BY event.stream_version DESC LIMIT 1) scan ON true)
     SELECT EXISTS (SELECT 1 FROM link WHERE NOT link.over AND (
           EXISTS (SELECT 1 FROM channel_outbound_operations operation
             WHERE operation.connection_id=link.connection_id AND operation.channel_listing_id=link.channel_listing_id
               AND operation.status IN ('pending','in-flight'))
           OR EXISTS (SELECT 1 FROM channel_outbound_lanes lane
             WHERE lane.connection_id=link.connection_id AND lane.channel_listing_id=link.channel_listing_id
               AND lane.blocked_reason='outcome-unknown')))
         OR EXISTS (SELECT 1 FROM channels_ebay_new_listings queued JOIN listing USING(listing_id)
           WHERE queued.due_at IS NOT NULL AND (queued.publishing_at IS NOT NULL OR queued.lease_id IS NOT NULL))
         OR EXISTS (SELECT 1 FROM reading WHERE reading.state='checking') AS unconfirmed,
       EXISTS (SELECT 1 FROM channels_ebay_order_lines line WHERE line.checked_at IS NULL
         AND (EXISTS (SELECT 1 FROM sale WHERE sale.connection_id=line.connection_id
               AND sale.external_listing_id=line.external_listing_id AND (NOT sale.managed OR sale.variation=line.variation))
           OR EXISTS (SELECT 1 FROM stock WHERE stock.connection_id=line.connection_id AND stock.listing_id=line.external_listing_id))
         AND (line.state IN ('pending','recording') OR "#,
    reason!(),
    r#" IS NOT NULL)) AS "order",
       EXISTS (SELECT 1 FROM sale WHERE sale.managed AND sale.ended_at IS NULL AND sale.delisted_at IS NULL)
         OR EXISTS (SELECT 1 FROM link WHERE link.ebay AND link.up AND NOT link.over) AS "ebay-managed",
       EXISTS (SELECT 1 FROM link WHERE NOT link.ebay AND NOT link.over AND link.up AND link.last_desired_intent IS NOT NULL) AS channel,
       EXISTS (SELECT 1 FROM origin WHERE origin.current_connection_id IS NULL)
         OR EXISTS (SELECT 1 FROM reading WHERE reading.current_connection_id IS NULL) AS "ebay-disconnected",
       EXISTS (SELECT 1 FROM origin WHERE origin.missing_at IS NOT NULL AND origin.confirmed_at IS NULL AND NOT "#,
    managed!(),
    r#") AS "ebay-ended",
       EXISTS (SELECT 1 FROM reading WHERE reading.recent IS NOT TRUE)
         OR EXISTS (SELECT 1 FROM stock WHERE NOT EXISTS (SELECT 1 FROM origin)) AS "ebay-unread",
       EXISTS (SELECT 1 FROM reading WHERE reading.recent AND reading.read IS NOT TRUE) AS "ebay-unclear",
       EXISTS (SELECT 1 FROM reading WHERE reading.live) AS "ebay-live",
       EXISTS (SELECT 1 FROM stock) AS "ownListing",
       /* Where the seller checks their eBay listings: the account that was not read well enough comes first. */
       coalesce(
         (SELECT current_connection_id FROM reading WHERE current_connection_id IS NOT NULL
           ORDER BY (read AND NOT live) IS TRUE LIMIT 1),
         (SELECT current_connection_id FROM origin WHERE current_connection_id IS NOT NULL LIMIT 1),
         (SELECT connection_id FROM stock LIMIT 1),
         (SELECT connection_id FROM link WHERE ebay AND up AND NOT over LIMIT 1)) AS "ebayConnectionId",
       NOT EXISTS (SELECT 1 FROM unnest($3::text[]) AS given(listing_id) WHERE NOT EXISTS (
         SELECT 1 FROM channels_listing_publication_facts fact
         WHERE fact.listing_id=given.listing_id AND fact.listing_status='withdrawn')) AS "knowsWithdrawn""#
);
/// Order reads first, as everywhere: they make the sale links.
const READS: &str = r#"SELECT 1 FROM channels_ebay_order_reads WHERE connection_id IN (
             SELECT connection_id FROM channels_ebay_listing_stock WHERE account_id=$1 AND item_id=$2
             UNION SELECT connection_id FROM channels_ebay_sale_links WHERE account_id=$1 AND inventory_item_id=$2)
           ORDER BY connection_id FOR UPDATE"#;
const LINKS: &str = r#"SELECT 1 FROM channels_ebay_sale_links WHERE account_id=$1 AND inventory_item_id=$2
           ORDER BY connection_id,external_listing_id,variation FOR UPDATE"#;
/// Only the old item is known as managed. Its listing is over by now, so the new item starts as a card that the
/// seller says is here. A reading that finds the listing up again undoes that.
const FOLLOWS: &str = concat!(
    r#"INSERT INTO channels_ebay_card_origins (account_id,item_id,binding_id,external_listing_id,added_at,seen_at,
             missing_at,managed_at,sold_at,confirmed_at)
           SELECT account_id,$3,binding_id,external_listing_id,added_at,seen_at,missing_at,managed_at,sold_at,
             CASE WHEN "#,
    managed!(),
    r#" THEN coalesce(confirmed_at,greatest(now(),missing_at)) ELSE confirmed_at END
           FROM channels_ebay_card_origins origin WHERE account_id=$1 AND item_id=$2
           ON CONFLICT DO NOTHING"#
);
const ADDED_READS: &str = concat!(
    r#"SELECT 1 FROM channels_ebay_order_reads WHERE connection_id IN (
             SELECT origin.connection_id FROM channels_ebay_listing_stock origin WHERE "#,
    from!(),
    r#")
           ORDER BY connection_id FOR UPDATE"#
);
/// A sale that is being recorded keeps its item until it is done, because Inventory knows it by that item.
const MOVE: &str = concat!(
    r#"UPDATE channels_ebay_listing_stock origin SET item_id=$3 WHERE "#,
    from!(),
    r#"
             AND NOT EXISTS (SELECT 1 FROM channels_ebay_order_lines line
               WHERE line.connection_id=origin.connection_id AND line.external_listing_id=origin.listing_id
                 AND line.checked_at IS NULL AND line.state IN ('pending','recording','unmapped'))
           RETURNING origin.connection_id,origin.listing_id"#
);
const MOVE_LINK: &str = r#"UPDATE channels_ebay_sale_links SET inventory_item_id=$5
             WHERE connection_id=$1 AND external_listing_id=$2 AND variation=$3 AND inventory_item_id=ANY($4::text[])"#;
/// What eBay's photos became for the old draft goes too, so they can be asked for again.
const FORGET: &str =
    "DELETE FROM channels_ebay_listing_photos WHERE connection_id=$1 AND listing_id=$2";

/// `stockListSeconds`
const RECENT: f64 = 3600.0;
/// `addedCardVariation`
const VARIATION: &str = "added";
/// What stands against a correction, in the order a seller is told of it. `CARD` answers in the same order.
const REFUSALS: [&str; 9] = [
    "unconfirmed",
    "order",
    "ebay-managed",
    "channel",
    "ebay-disconnected",
    "ebay-ended",
    "ebay-unread",
    "ebay-unclear",
    "ebay-live",
];

/// A card in stock, and the certification numbers an eBay listing of it can have: the one it has and the one it is
/// about to get.
#[derive(Clone, Copy)]
pub struct Card<'a> {
    pub account: &'a str,
    pub item: &'a str,
    pub numbers: &'a [Option<&'a str>],
}

/// Where else a card is for sale.
#[derive(Debug, PartialEq)]
pub struct Elsewhere {
    /// Why it can't become another item while that is so.
    pub refusal: Option<&'static str>,
    /// It was added from the seller's own eBay listing, which stays as it is.
    pub is_own_listing: bool,
    /// The connected eBay account where the seller can check this card's listings.
    pub connection: Option<String>,
}

/// A certification number as it is compared: without spaces, a leading # or a difference of case.
pub fn comparable(number: &str) -> String {
    let normal: String = number.nfkc().collect();
    let mut text = normal.to_uppercase();
    text.retain(|c| !js::is_whitespace(c));
    text.strip_prefix('#').unwrap_or(&text).to_owned()
}

/// `identifyingCertificate`: text without a real number ("N/A", "0") identifies nothing.
fn identifying(numbers: &[Option<&str>]) -> Vec<String> {
    let numbers = numbers.iter().flatten().map(|number| comparable(number));
    let is_one = |number: &String| number.contains(|c| matches!(c, '1'..='9'));
    numbers.filter(is_one).collect()
}

/// `readChannels`
pub async fn read(db: &Pool, card: Card<'_>) -> Result<Elsewhere, DbError> {
    look(&mut db.session().await?, card, &[]).await
}

/// `prepareItem`: looks again right before the card moves to `to`, after every sale and end that is being recorded.
/// Answers why it must not. Where nothing stands against it, what keeps the card off sale because of its eBay listing
/// also counts for the new item, from before that exists.
pub async fn prepare(
    db: &Pool,
    card: Card<'_>,
    to: &str,
    withdrawn: &[String],
) -> Result<Option<&'static str>, DbError> {
    let mut session = db.session().await?;
    session.begin().await?;
    session.execute(ADDED, &[text(&Some(card.account))]).await?;
    let of = [text(&card.account), text(&card.item), text(&to)];
    session.query(READS, &of[..2]).await?;
    session.query(LINKS, &of[..2]).await?;
    let refusal = look(&mut session, card, withdrawn).await?.refusal;
    if refusal.is_none() {
        session.execute(FOLLOWS, &of).await?;
    }
    session.commit().await?;
    Ok(refusal)
}

/// `readEarlierItems`: whether the eBay listing a card was added from still names an item it was before.
pub async fn is_behind(db: &Pool, account: &str, earlier: &[String]) -> Result<bool, DbError> {
    behind(&mut db.session().await?, account, earlier).await
}

/// `moveAddedListing`: an eBay listing that a card was added from sells `item` from now on. Answers as
/// [`is_behind`]. Safe to repeat.
pub async fn move_added(
    db: &Pool,
    account: &str,
    item: &str,
    earlier: &[String],
) -> Result<bool, DbError> {
    let mut session = db.session().await?;
    session.begin().await?;
    let past = [text(&account), texts(&earlier), text(&item)];
    session.query(ADDED_READS, &past[..2]).await?;
    for row in session.query(MOVE, &past).await? {
        let (connection, listing): (String, String) = (column(&row, 0)?, column(&row, 1)?);
        let link = [
            text(&connection),
            text(&listing),
            text(&VARIATION),
            texts(&earlier),
            text(&item),
        ];
        session.execute(MOVE_LINK, &link).await?;
        session.execute(FORGET, &link[..2]).await?;
    }
    let is_behind = behind(&mut session, account, earlier).await?;
    session.commit().await?;
    Ok(is_behind)
}

async fn behind(session: &mut Session, account: &str, earlier: &[String]) -> Result<bool, DbError> {
    let rows = session
        .query(BEHIND, &[text(&account), texts(&earlier)])
        .await?;
    column(rows.first().ok_or(DbError::Column)?, 0)
}

/// `readCard`. A publication that starts from older facts could still put the card up, so the withdrawal of its
/// listings has to have arrived.
async fn look(
    session: &mut Session,
    card: Card<'_>,
    withdrawn: &[String],
) -> Result<Elsewhere, DbError> {
    let numbers = identifying(card.numbers);
    let of = [
        text(&card.account),
        text(&card.item),
        texts(&withdrawn),
        (&RECENT as _, Type::FLOAT8),
        texts(&numbers),
    ];
    let rows = session.query(CARD, &of).await?;
    elsewhere(rows.first().ok_or(DbError::Column)?)
}

fn elsewhere(row: &Row) -> Result<Elsewhere, DbError> {
    let mut stands = [false; REFUSALS.len()];
    for (at, stands) in stands.iter_mut().enumerate() {
        *stands = column(row, at)?;
    }
    let knows_withdrawn = column(row, REFUSALS.len() + 2)?;
    Ok(Elsewhere {
        refusal: refusal(stands, knows_withdrawn),
        is_own_listing: column(row, REFUSALS.len())?,
        connection: column(row, REFUSALS.len() + 1)?,
    })
}

fn refusal(stands: [bool; REFUSALS.len()], knows_withdrawn: bool) -> Option<&'static str> {
    let first = REFUSALS.into_iter().zip(stands).find(|(_, stands)| *stands);
    let unconfirmed = (!knows_withdrawn).then_some(REFUSALS[0]);
    first.map(|(refusal, _)| refusal).or(unconfirmed)
}

fn text(text: &(dyn ToSql + Sync)) -> Param<'_> {
    (text, Type::TEXT)
}

fn texts(texts: &(dyn ToSql + Sync)) -> Param<'_> {
    (texts, Type::TEXT_ARRAY)
}

#[cfg(test)]
mod tests;
