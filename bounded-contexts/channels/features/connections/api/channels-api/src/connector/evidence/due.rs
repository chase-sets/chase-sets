//! Which of a seller's cards an extension is to read the prices of next: `claimSellerMarketEvidence` of
//! `read-model/seller-market-evidence.ts`, at the pace of `domain/seller-market-evidence-pace.ts`. Cards that were never
//! read and cards that are due again take turns, so neither waits until there are none of the others. A card is read for
//! the SKUs of it that are in stock on TCGplayer, whatever its listing's state, and for the ones Channels knows itself.

use super::INTERVAL_MS;
use crate::{
    Row, column,
    connector::{
        Refusal, grants,
        history::{due::seller, opens},
        skus::Scope,
    },
    iso,
    manual::bind::Said,
    matched::Stock,
    millis, read_on, text, texts,
};
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_event_store::Session;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// `marketRefreshAfterMs`, `marketUnansweredBackoffMs` and `marketTurnMs`
pub const AGAIN_MS: i64 = 20 * 3_600_000;
pub const UNANSWERED_MS: i64 = 86_400_000;
pub const TURN_MS: i64 = 5 * 60_000;
/// `sellerMarketEvidenceRequestLifetimeMs`
pub const LASTS_MS: i64 = 15 * 60_000;
/// `fullMarketRead` and `newestMarketRead`: how many cards, and how many pages of the sales of each.
pub const FULL: (usize, i64) = (1, 4);
pub const NEWEST: (usize, i64) = (3, super::NEWEST_PAGES);
/// `sellerMarketEvidenceSkusPerProduct`
pub const SKUS: usize = 16;
/// `sellerMarketEvidenceCurrency`
pub const CURRENCY: &str = "USD";

pub const ENDED: &str = "SELECT 1 FROM channel_tcgplayer_seller_binding_accounts WHERE account_id=$1 AND closed_at IS NOT NULL";
pub const LAST: &str =
    "SELECT issued_at,expires_at,admitted_digest,admitted_at,next_request_at,first_read
       FROM channel_seller_market_evidence_requests
       WHERE connection_id=$1 ORDER BY issued_at DESC LIMIT 1";
/// `readDueProducts`: the cards in stock that are due, as many of each kind as one request takes.
pub const DUE: &str = "WITH stock AS (
       SELECT catalog_item_id, max(updated_at) AS changed_at FROM channels_inventory_item_facts
       WHERE account_id=$2 AND total_quantity > 0 GROUP BY catalog_item_id
     ), listed AS (
       SELECT DISTINCT catalog_item_id FROM channels_listing_publication_facts
       WHERE account_id=$2 AND listing_status='active'
     ), matched AS (
  SELECT catalog_item_id, array_agg(sku_id ORDER BY sku_id) AS sku_ids, sum(value_minor) AS value_minor
  FROM unnest($9::text[],$10::bigint[],$11::numeric[]) AS sku(catalog_item_id,sku_id,value_minor)
  GROUP BY catalog_item_id
     ), products AS (
       -- Keep the product link check in step with market-coverage.ts.
       SELECT DISTINCT stock.catalog_item_id, stock.changed_at,
         CASE WHEN ref.external_key ~ '^product:[1-9][0-9]{0,9}(:(foil|1st-edition|reverse-holofoil))?$'
              THEN split_part(ref.external_key, ':', 2)::bigint END AS product_id
       FROM stock JOIN channels_external_catalog_item_reference_facts ref
         ON ref.provider_key='tcgplayer' AND ref.catalog_item_id=stock.catalog_item_id AND ref.link_state='linked'
     ), asked AS (
       SELECT card.key::bigint AS product_id, card.value AS catalog_item_id, max(issued_at) AS asked_at
       FROM channel_seller_market_evidence_requests, jsonb_each_text(catalog_items) AS card
       WHERE connection_id=$1 AND issued_at > $5 GROUP BY 1,2
     ), cards AS MATERIALIZED (
       -- Which cards are due is left to the turns: filtered here, the planner expects a single card
       -- and joins a large store row by row.
       SELECT products.catalog_item_id, products.product_id, products.changed_at, card.read_at,
         matched.sku_ids AS matched_skus, COALESCE(matched.value_minor, 0) AS value_minor,
         products.changed_at > card.read_at AS changed,
         listed.catalog_item_id IS NOT NULL AS listed,
         COALESCE(card.full_read_after <= $3, true) AS full_read,
         asked.asked_at IS NOT NULL AND (card.read_at IS NULL OR card.read_at < asked.asked_at) AS unanswered
       FROM products
       LEFT JOIN listed USING (catalog_item_id)
       LEFT JOIN matched USING (catalog_item_id)
       LEFT JOIN asked USING (product_id, catalog_item_id)
       LEFT JOIN channel_seller_market_evidence_products card
         ON card.connection_id=$1 AND card.provider_product_id=products.product_id
        AND card.catalog_item_id=products.catalog_item_id
     ), due AS (
       (
  SELECT true AS first, products.* FROM (
    SELECT * FROM cards WHERE read_at IS NULL ORDER BY unanswered, listed DESC, value_minor DESC, changed_at DESC, product_id, catalog_item_id OFFSET 0
  ) AS products
  WHERE product_id <= 2147483647 AND length(catalog_item_id) <= 128 AND catalog_item_id ~ '^[A-Za-z0-9_:-]+$'
    AND (matched_skus IS NOT NULL OR EXISTS (
  SELECT substring(sku.external_key FROM 5)::bigint AS sku_id FROM channels_external_product_reference_facts sku
  WHERE sku.provider_key='tcgplayer' AND sku.catalog_item_id=products.catalog_item_id
    AND sku.link_state='linked' AND sku.external_key ~ '^sku:[1-9][0-9]{0,14}$'
  UNION
  SELECT channel_tcgplayer_listing_sku(link.external_listing_id)::bigint FROM channels_listing_publication_facts listing
  JOIN channels_channel_listing_links link ON link.connection_id=$1 AND link.listing_id=listing.listing_id
  WHERE listing.account_id=$2 AND listing.catalog_item_id=products.catalog_item_id
    AND channel_tcgplayer_listing_sku(link.external_listing_id) ~ '^[1-9][0-9]{0,14}$'))
  ORDER BY unanswered, listed DESC, value_minor DESC, changed_at DESC, product_id, catalog_item_id LIMIT $6)
       UNION ALL
       (
  SELECT false AS first, products.* FROM (
    SELECT * FROM cards WHERE read_at <= $4 ORDER BY unanswered, changed DESC, read_at, product_id, catalog_item_id OFFSET 0
  ) AS products
  WHERE product_id <= 2147483647 AND length(catalog_item_id) <= 128 AND catalog_item_id ~ '^[A-Za-z0-9_:-]+$'
    AND (matched_skus IS NOT NULL OR EXISTS (
  SELECT substring(sku.external_key FROM 5)::bigint AS sku_id FROM channels_external_product_reference_facts sku
  WHERE sku.provider_key='tcgplayer' AND sku.catalog_item_id=products.catalog_item_id
    AND sku.link_state='linked' AND sku.external_key ~ '^sku:[1-9][0-9]{0,14}$'
  UNION
  SELECT channel_tcgplayer_listing_sku(link.external_listing_id)::bigint FROM channels_listing_publication_facts listing
  JOIN channels_channel_listing_links link ON link.connection_id=$1 AND link.listing_id=listing.listing_id
  WHERE listing.account_id=$2 AND listing.catalog_item_id=products.catalog_item_id
    AND channel_tcgplayer_listing_sku(link.external_listing_id) ~ '^[1-9][0-9]{0,14}$'))
  ORDER BY unanswered, changed DESC, read_at, product_id, catalog_item_id LIMIT $7)
     )
     SELECT products.first, products.catalog_item_id, products.product_id::text AS product_id, products.full_read,
       ARRAY(SELECT sku_id::text FROM (
  SELECT substring(sku.external_key FROM 5)::bigint AS sku_id FROM channels_external_product_reference_facts sku
  WHERE sku.provider_key='tcgplayer' AND sku.catalog_item_id=products.catalog_item_id
    AND sku.link_state='linked' AND sku.external_key ~ '^sku:[1-9][0-9]{0,14}$'
  UNION
  SELECT channel_tcgplayer_listing_sku(link.external_listing_id)::bigint FROM channels_listing_publication_facts listing
  JOIN channels_channel_listing_links link ON link.connection_id=$1 AND link.listing_id=listing.listing_id
  WHERE listing.account_id=$2 AND listing.catalog_item_id=products.catalog_item_id
    AND channel_tcgplayer_listing_sku(link.external_listing_id) ~ '^[1-9][0-9]{0,14}$'
         UNION SELECT unnest(products.matched_skus)) skus ORDER BY skus.sku_id LIMIT $8) AS sku_ids
     FROM due AS products";
pub const ISSUE: &str = "INSERT INTO channel_seller_market_evidence_requests
       (request_id,connection_id,account_id,pairing_id,grant_id,request,catalog_items,currency_code,issued_at,expires_at,
        first_read,listings_only)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12::jsonb)";
/// Whether prices come before a long import now.
pub const HAD_TURN: &str = "SELECT NOT EXISTS (
       SELECT 1 FROM channel_seller_market_evidence_requests WHERE connection_id=$1 AND issued_at>$2
     ) AS price_turn";

/// Where the work that is given says the one printing and language of each card's listings.
pub const ONLY: &str = "listingsOnly";

/// A card that is due.
#[derive(Clone, Debug, PartialEq)]
struct Card {
    item: String,
    product: i64,
    skus: Vec<i64>,
    /// It is read with all the sales that are shown, and not with the newest alone.
    is_full: bool,
}

impl Card {
    fn of(row: &Row) -> Result<Self, Failed> {
        let number = |text: &str| text.parse().map_err(|_| rows::unread());
        let skus = texts(column(row, "sku_ids")?);
        Ok(Self {
            item: text(row, "catalog_item_id")?.to_owned(),
            product: number(text(row, "product_id")?)?,
            skus: skus.into_iter().map(number).collect::<Result<_, _>>()?,
            is_full: column(row, "full_read")?.as_bool() == Some(true),
        })
    }
}

/// What is asked for now, and how it is read.
#[derive(Debug, PartialEq)]
struct Turn {
    cards: Vec<Card>,
    is_first: bool,
    is_full: bool,
}

impl Turn {
    /// None of no card.
    fn of(first: Vec<Card>, later: Vec<Card>, was_first: bool) -> Option<Self> {
        let is_first = !first.is_empty() && (!was_first || later.is_empty());
        let is_full = is_first || later.first()?.is_full;
        let mut cards = match (is_first, is_full) {
            (true, _) => first,
            (false, true) => later.into_iter().take(1).collect(),
            (false, false) => later.into_iter().filter(|card| !card.is_full).collect(),
        };
        // Another printing under the same product has the next turn.
        let mut products = HashSet::new();
        cards.retain(|card| products.insert(card.product));
        Some(Self {
            cards,
            is_first,
            is_full,
        })
    }

    /// By product, as JavaScript also has the members of an object whose names are numbers.
    fn in_order(&self) -> Vec<&Card> {
        let mut cards: Vec<&Card> = self.cards.iter().collect();
        cards.sort_by_key(|card| card.product);
        cards
    }

    /// `listingsOnlyByProduct`
    fn only(&self, stock: &Stock) -> Map<String, Value> {
        let cards = self.in_order().into_iter().filter_map(|card| {
            let only = stock.only(&card.item);
            (!only.is_empty()).then(|| (card.product.to_string(), only.into()))
        });
        cards.collect()
    }

    /// `buildSellerMarketEvidenceRequest`
    fn asks(&self, id: &str, at: &str) -> Value {
        let cards = self.in_order();
        let product = |card: &&Card| {
            json!({
                "productId": card.product,
                "skuIds": card.skus,
                "skuTargetCount": card.skus.len(),
            })
        };
        let pages = if self.is_full { FULL.1 } else { NEWEST.1 };
        json!({
            "contractVersion": 1,
            "requestId": id,
            "phase": "secondary",
            "issuedAt": at,
            "products": cards.iter().map(product).collect::<Vec<_>>(),
            "posture": {
                "salesOffset": 0,
                "salesLimit": 100,
                "salesPageSize": super::PAGE,
                "salesPageBudget": pages,
                "salesConditions": [],
                "salesLanguages": [],
                "salesVariants": [],
                "salesListingType": "ListingWithoutPhotos",
                "listingsVerifiedOnly": false,
                "listingsPageSize": 50,
                "listingsPageBudget": 2,
                "listingsDeliveredCeiling": "10000.00",
                "historyRange": "annual",
                "timeoutMs": 15_000,
            },
        })
    }
}

/// `readMarketPace`: none while the last request keeps the next one away, and otherwise whether that one was for cards
/// that were never read.
pub async fn pace(db: &mut Session, connection: &str, at: &str) -> Result<Option<bool>, Failed> {
    let last = read_on(db, LAST, &Said::all(&[connection.into()])).await?;
    match last.first() {
        Some(last) => follows(last, millis(at)?),
        None => Ok(Some(false)),
    }
}

fn follows(last: &Row, now: i64) -> Result<Option<bool>, Failed> {
    let at = |name: &str| match column(last, name)? {
        Value::Null => Ok(None),
        _ => millis(text(last, name)?).map(Some),
    };
    let issued = at("issued_at")?.ok_or_else(rows::unread)?;
    let ends = at("expires_at")?.ok_or_else(rows::unread)?;
    let next = match at("next_request_at")? {
        Some(next) => next,
        None => at("admitted_at")?.unwrap_or(issued) + INTERVAL_MS,
    };
    let is_open = column(last, "admitted_digest")?.is_null() && ends > now;
    let was_first = column(last, "first_read")?.as_bool() != Some(false);
    Ok((!is_open && next <= now).then_some(was_first))
}

/// The cards that are due, those that were never read before the others.
async fn cards(
    db: &mut Session,
    of: Scope<'_>,
    at: &str,
    stock: &Stock,
) -> Result<(Vec<Card>, Vec<Card>), Failed> {
    let now = millis(at)?;
    let (read, asked) = (iso(now - AGAIN_MS)?, iso(now - UNANSWERED_MS)?);
    let most = [FULL.0, NEWEST.0, SKUS].map(|most| most.to_string());
    let [items, skus, values] = stock.columns();
    let params = [
        of.connection,
        of.account,
        at,
        &read,
        &asked,
        &most[0],
        &most[1],
        &most[2],
        &items,
        &skus,
        &values,
    ]
    .map(Said::from);
    let (mut first, mut later) = (Vec::new(), Vec::new());
    for row in read_on(db, DUE, &Said::all(&params)).await? {
        match column(&row, "first")?.as_bool() {
            Some(true) => first.push(Card::of(&row)?),
            _ => later.push(Card::of(&row)?),
        }
    }
    Ok((first, later))
}

/// Whether there is a card to read. A seller who has none is not asked to let the extension read prices.
pub(in crate::connector) async fn waits(
    db: &mut Session,
    of: Scope<'_>,
    at: &str,
    stock: &Stock,
) -> Result<bool, Refusal> {
    if has_ended(db, of.account).await? {
        return Ok(false);
    }
    let (first, later) = cards(db, of, at, stock).await?;
    Ok(!first.is_empty() || !later.is_empty())
}

/// The next request, if it is time for one. What it asks of a card's listings is said beside it.
pub(in crate::connector) async fn next(
    db: &mut Session,
    of: Scope<'_>,
    at: &str,
    stock: &Stock,
) -> Result<Option<Value>, Refusal> {
    if has_ended(db, of.account).await? {
        return Ok(None);
    }
    let Some(was_first) = pace(db, of.connection, at).await? else {
        return Ok(None);
    };
    let (first, later) = cards(db, of, at, stock).await?;
    let Some(turn) = Turn::of(first, later, was_first) else {
        return Ok(None);
    };
    // Under the lock of the account's sellers, so that none is asked for an account that closes.
    opens(db, of.account).await?;
    let id = grants::uuid()?;
    let asked = turn.asks(&id, at);
    let items = turn.cards.iter();
    let items = items.map(|card| (card.product.to_string(), card.item.as_str().into()));
    let items = Value::Object(items.collect::<Map<_, _>>()).to_string();
    let only = Value::Object(turn.only(stock));
    let asked_only = only.to_string();
    let (told, ends) = (asked.to_string(), iso(millis(at)? + LASTS_MS)?);
    let is_first = if turn.is_first { "true" } else { "false" };
    let params = [
        &*id,
        of.connection,
        of.account,
        of.pairing,
        of.grant,
        &told,
        &items,
        CURRENCY,
        at,
        &ends,
        is_first,
        &asked_only,
    ]
    .map(Said::from);
    db.query(ISSUE, &Said::all(&params)).await?;
    let seller = seller(db, of.connection).await?;
    Ok(Some(
        json!({ "request": asked, "seller": seller, ONLY: only }),
    ))
}

/// `tcgplayerSellerAccountClosed`
async fn has_ended(db: &mut Session, account: &str) -> Result<bool, Failed> {
    let found = read_on(db, ENDED, &Said::all(&[account.into()])).await?;
    Ok(!found.is_empty())
}

#[cfg(test)]
mod tests {
    use super::{super::batch::Request, *};

    fn card(item: &str, product: i64, is_full: bool) -> Card {
        Card {
            item: item.into(),
            product,
            skus: vec![1, 2],
            is_full,
        }
    }

    fn named(turn: Option<Turn>) -> Option<(String, bool, bool)> {
        turn.map(|turn| {
            let items = turn.cards.iter().map(|card| &*card.item);
            let items = items.collect::<Vec<_>>().join(" ");
            (items, turn.is_first, turn.is_full)
        })
    }

    #[test]
    fn cards_that_were_never_read_take_turns_with_the_others() {
        let first = || vec![card("a", 1, true)];
        let later = || vec![card("b", 2, false), card("c", 3, true), card("d", 2, false)];
        let of = |first, later, was| named(Turn::of(first, later, was));
        let is = |items: &str, is_first, is_full| Some((items.to_owned(), is_first, is_full));
        assert_eq!(of(vec![], vec![], false), None);
        assert_eq!(of(first(), later(), false), is("a", true, true));
        assert_eq!(of(first(), vec![], true), is("a", true, true));
        // Neither a card that is read in full nor a second printing comes along.
        assert_eq!(of(first(), later(), true), is("b", false, false));
        let full = vec![card("c", 3, true), card("b", 2, false)];
        assert_eq!(of(vec![], full, false), is("c", false, true));
    }

    #[test]
    fn what_is_asked_for_can_be_answered() {
        let cards = vec![card("b", 9, false), card("a", 7, false)];
        let turn = Turn::of(vec![], cards, false).unwrap();
        let id = "0a1b2c3d-0000-4000-8000-0123456789ab";
        let asked = turn.asks(id, "2026-07-01T10:00:00.000Z");
        let read = Request::of(&asked).unwrap();
        assert_eq!(read.sales_pages, NEWEST.1);
        assert_eq!(asked["products"][0]["productId"], 7);
        assert!(turn.only(&Stock::default()).is_empty());
    }

    #[test]
    fn a_request_follows_an_answer() {
        const NOW: i64 = 1_782_900_000_000;
        let time = |ms: i64| iso(NOW + ms).unwrap();
        let of = |change: Value| {
            let mut last = json!({
                "issued_at": time(-INTERVAL_MS), "expires_at": time(1), "admitted_digest": "d",
                "admitted_at": time(-INTERVAL_MS), "next_request_at": null, "first_read": false,
            });
            for (name, value) in change.as_object().unwrap() {
                last[name] = value.clone();
            }
            follows(last.as_object().unwrap(), NOW).unwrap()
        };
        assert_eq!(of(json!({})), Some(false));
        assert_eq!(of(json!({ "first_read": null })), Some(true));
        assert_eq!(of(json!({ "admitted_at": time(1 - INTERVAL_MS) })), None);
        assert_eq!(of(json!({ "next_request_at": time(1) })), None);
        assert_eq!(of(json!({ "next_request_at": time(0) })), Some(false));
        // One that may still be answered is the only one.
        let open = json!({ "admitted_digest": null, "admitted_at": null });
        assert_eq!(of(open), None);
        let over = json!({ "admitted_digest": null, "admitted_at": null, "expires_at": time(0) });
        assert_eq!(of(over), Some(false));
    }
}
