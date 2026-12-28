//! The incumbent's shared market effects: listing, offer and account realtime
//! patches, the search index's market signals, Google Shopping row refreshes,
//! slug redirects and account reputation, each with the incumbent's
//! statements and in its order.
use super::bind::{Bind, execute, ids, query};
use crate::PROJECTION;
use crate::listing_json::listing_json_object;
use chase_sets_projection_runner::{
    Fact,
    postgres::{
        Error, Handler,
        realtime::{self, Patch},
        row::node_row,
    },
};
use serde_json::{Map, Value, json};

/// `pickDiscoveryPublicListingFields`'s fields, in its order.
const PUBLIC_LISTING_FIELDS: [&str; 37] = [
    "listing_id",
    "listing_slug",
    "product_slug",
    "account_id",
    "seller_slug",
    "seller_display_name",
    "seller_listing_availability_status",
    "seller_listing_availability_reason_category",
    "seller_listing_available_again_on",
    "seller_available_again_at",
    "seller_at_capacity",
    "seller_average_rating",
    "seller_review_count",
    "seller_badges",
    "seller_founder_number",
    "google_shopping_structured_data_payload",
    "catalog_catalog_item_id",
    "catalog_item_slug",
    "product_id",
    "item_title",
    "item_subtitle",
    "card_variant",
    "selected_options",
    "product_summary",
    "graded_card",
    "ship_from_code",
    "price_amount",
    "price_currency_code",
    "listing_stream_version",
    "shipping_allowance_percentage_bps",
    "max_units_per_order",
    "max_units_per_day",
    "max_units_per_customer_account",
    "status",
    "visible_quantity",
    "created_at",
    "updated_at",
];

const LISTING: &str = "SELECT
       listing.*,
       item.slug AS catalog_item_slug,
       account.seller_slug,
       account.seller_display_name,
       account.seller_listing_availability_status,
       account.status AS seller_account_status,
       account.seller_listing_availability_reason_category,
       account.seller_listing_available_again_on::text AS seller_listing_available_again_on,
       account.seller_available_again_at::text AS seller_available_again_at,
       COALESCE(account.seller_at_capacity, false) AS seller_at_capacity,
       account.average_rating_as_seller::text AS seller_average_rating,
       account.rating_count_as_seller AS seller_review_count,
       LEAST(
         listing.quantity_cap,
         GREATEST(
           COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
           0
         )
       ) AS visible_quantity
     FROM discovery_market_listings AS listing
     INNER JOIN discovery_market_accounts AS account
       ON account.account_id = listing.account_id
     LEFT JOIN discovery_item_detail_pages AS item
       ON item.catalog_item_id = listing.catalog_catalog_item_id
     WHERE listing.listing_id = $1";

const SUMMARY: &str = "WITH startable_listing AS (
       SELECT
         discovery_market_listings.price_amount,
         discovery_market_listings.price_currency_code,
         LEAST(
           discovery_market_listings.quantity_cap,
           GREATEST(
             COALESCE(discovery_market_listings.supply_total_quantity, discovery_market_listings.quantity_cap) -
               COALESCE(discovery_market_listings.active_held_quantity, 0),
             0
           )
         ) AS visible_quantity
       FROM discovery_market_listings
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = discovery_market_listings.account_id
       WHERE catalog_catalog_item_id = $1
         AND discovery_market_listings.status = 'active'
       AND account.status = 'active'
         AND discovery_market_listings.price_currency_code ~ '^[A-Z]{3}$'
         AND discovery_market_listings.listing_stream_version > 0
         AND account.seller_listing_availability_status = 'available'
         AND discovery_market_listings.product_measure_snapshot IS NOT NULL
     )
     SELECT
       CASE
         WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_amount::numeric)::text
         ELSE NULL
       END AS lowest_price_amount,
       CASE
         WHEN COUNT(DISTINCT price_currency_code) = 1 THEN MIN(price_currency_code)
         ELSE NULL
       END AS lowest_price_currency_code,
       COUNT(*)::integer AS active_listing_count,
       COALESCE(SUM(visible_quantity), 0)::integer AS total_visible_quantity
     FROM startable_listing
     WHERE visible_quantity > 0";

/// `lockSearchIndexMarketSignals`: the search projection takes the same item
/// lock before its live upsert, so neither refresh misses the other's
/// uncommitted row or listing.
const SEARCH_SIGNALS_LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended('discovery-search-market-signals:' || $1::text, 0))";

/// `refreshSearchIndexMarketSignals` on `discovery_search_items`, with
/// `buyerVisibleListingQuantitySql` and `buyerVisibleListingPredicateSql`
/// expanded. It runs as its own statement after the lock.
const SEARCH_SIGNALS: &str = "UPDATE discovery_search_items AS item
     SET lowest_price_amount = market.lowest_price_amount,
         lowest_price_currency_code = market.lowest_price_currency_code,
         visible_quantity = market.visible_quantity
     FROM (
       SELECT
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_amount::numeric) ELSE NULL END AS lowest_price_amount,
         CASE WHEN COUNT(DISTINCT listing.price_currency_code) = 1
           THEN MIN(listing.price_currency_code) ELSE NULL END AS lowest_price_currency_code,
         SUM(LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ))::integer AS visible_quantity
       FROM discovery_market_listings AS listing
       INNER JOIN discovery_market_accounts AS account
         ON account.account_id = listing.account_id
       WHERE listing.catalog_catalog_item_id = $1
         AND listing.status = 'active'
           AND account.status = 'active'
           AND listing.price_currency_code IS NOT NULL
           AND listing.listing_stream_version > 0
           AND account.seller_listing_availability_status = 'available'
           AND listing.product_measure_snapshot IS NOT NULL
           AND LEAST(
           listing.quantity_cap,
           GREATEST(
             COALESCE(listing.supply_total_quantity, listing.quantity_cap) - COALESCE(listing.active_held_quantity, 0),
             0
           )
         ) > 0
     ) AS market
     WHERE item.catalog_item_id = $1
       AND (item.lowest_price_amount, item.lowest_price_currency_code, item.visible_quantity)
         IS DISTINCT FROM (market.lowest_price_amount, market.lowest_price_currency_code, market.visible_quantity)";

const OFFER: &str = "SELECT
       offer.*,
       account.seller_slug AS buyer_slug,
       account.status AS buyer_account_status,
       COALESCE(standing.offers_away, FALSE) AS buyer_offers_away,
       account.seller_display_name AS buyer_display_name,
       account.average_rating_as_buyer::text AS buyer_average_rating,
       account.review_count_as_buyer AS buyer_review_count
     FROM discovery_offer_demand_matches AS offer
     INNER JOIN discovery_market_accounts AS account
       ON account.account_id = offer.buyer_account_id
     LEFT JOIN discovery_buyer_offer_standing AS standing
       ON standing.account_id = offer.buyer_account_id
     WHERE offer.offer_id = $1";

const ACCOUNT_LISTINGS: &str = "SELECT listing_id
       FROM discovery_market_listings
       WHERE account_id = $1
         AND status = 'active'
         AND listing_id > $2
       ORDER BY listing_id ASC
       LIMIT 100";

const BUYER_OFFERS: &str = "SELECT offer_id
       FROM discovery_offer_demand_matches
       WHERE buyer_account_id = $1
         AND status = 'submitted'
         AND offer_id > $2
       ORDER BY offer_id ASC
       LIMIT 100";

/// `refreshAffectedRows` over a seller's active listings.
const SELLER_ACTIVE_LISTINGS: &str = "SELECT listing_id AS listing_id FROM discovery_market_listings WHERE account_id = $1 AND status = $2";
/// `refreshAffectedRows` over all of a seller's listings.
const SELLER_LISTINGS: &str =
    "SELECT listing_id AS listing_id FROM discovery_market_listings WHERE account_id = $1";

const SLUG_REDIRECT: &str = "INSERT INTO discovery_slug_redirects (
       entity_kind,
       slug,
       entity_id,
       target_slug,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (entity_kind, slug) DO UPDATE SET
       entity_id = EXCLUDED.entity_id,
       target_slug = EXCLUDED.target_slug,
       updated_at = EXCLUDED.updated_at";

const PAGE: usize = 100;

pub const PUBLIC_MARKET: &str = "public:market";
pub fn item_topic(id: &str) -> String {
    format!("item:{id}")
}
pub fn listing_topic(id: &str) -> String {
    format!("listing:{id}")
}
pub fn account_topic(id: &str) -> String {
    format!("public-account:{id}")
}

/// `createDiscoveryProjectionPatch`.
pub fn projection_patch(topics: &[String], changes: Vec<Value>) -> Value {
    json!({
        "kind": "projection.patch",
        "context": "discovery",
        "projection": PROJECTION,
        "topics": topics,
        "changes": changes,
    })
}

pub fn account_upsert_patch(account_id: &str, account: Value) -> Value {
    projection_patch(
        &[PUBLIC_MARKET.to_owned(), account_topic(account_id)],
        vec![
            json!({"op": "upsert", "entity": "discovery.publicAccount", "id": account_id, "value": account}),
        ],
    )
}

pub fn account_remove_patch(account_id: &str) -> Value {
    projection_patch(
        &[PUBLIC_MARKET.to_owned(), account_topic(account_id)],
        vec![json!({"op": "remove", "entity": "discovery.publicAccount", "id": account_id})],
    )
}

/// `recordRealtimeProjectionPatch` with `topics: patch.topics`.
pub async fn emit(
    handler: &Handler<'_>,
    row: &Fact,
    patch_key: &str,
    patch: &Value,
) -> Result<(), Error> {
    let topics = patch["topics"]
        .as_array()
        .and_then(|topics| {
            topics
                .iter()
                .map(|t| t.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        })
        .ok_or(Error::State)?;
    realtime::record(
        handler,
        &Patch {
            source_global_position: row.position,
            projection_name: PROJECTION,
            patch_key,
            topics: &topics,
            recorded_at: &row.recorded_at,
            patch,
        },
    )
    .await
}

/// One row as node-postgres renders it, with `selected_options` read as an
/// array (`Array.isArray(...) ? ... : []`).
fn loaded(rows: &[tokio_postgres::Row]) -> Result<Option<Map<String, Value>>, Error> {
    match rows {
        [] => Ok(None),
        [row] => {
            let mut map = node_row(row)?;
            if !map.get("selected_options").is_some_and(Value::is_array) {
                map.insert("selected_options".into(), json!([]));
            }
            Ok(Some(map))
        }
        _ => Err(Error::State),
    }
}

fn text<'m>(map: &'m Map<String, Value>, key: &str) -> Result<&'m str, Error> {
    map.get(key).and_then(Value::as_str).ok_or(Error::State)
}

/// `(value ?? "active") === "active"`.
fn active_or_missing(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => true,
        Some(v) => v.as_str() == Some("active"),
    }
}

async fn summary(handler: &Handler<'_>, catalog_item_id: &str) -> Result<Value, Error> {
    let rows = query(handler, SUMMARY, &[Bind::text(catalog_item_id)]).await?;
    let row = match rows.as_slice() {
        [row] => node_row(row)?,
        _ => return Err(Error::State),
    };
    let count = row
        .get("active_listing_count")
        .and_then(Value::as_i64)
        .ok_or(Error::State)?;
    Ok(if count > 0 {
        Value::Object(row)
    } else {
        json!({
            "lowest_price_amount": null,
            "lowest_price_currency_code": null,
            "active_listing_count": 0,
            "total_visible_quantity": 0,
        })
    })
}

/// `createDiscoveryListingPatch`.
fn listing_patch(
    topics: &[String],
    listing: &Map<String, Value>,
    summary: Value,
) -> Result<Value, Error> {
    let listing_id = text(listing, "listing_id")?;
    let catalog = text(listing, "catalog_catalog_item_id")?;
    let seller_active = active_or_missing(listing.get("seller_account_status"));
    let visible = match listing.get("visible_quantity") {
        None | Some(Value::Null) => 0.0,
        Some(v) => v.as_f64().ok_or(Error::State)?,
    };
    // Older rows can hold the snapshot as JSON text until the schema backfill
    // converts them.
    let measured = listing_json_object(listing.get("product_measure_snapshot"))
        .map_err(|_| Error::State)?
        .is_some();
    let real = listing.get("status").and_then(Value::as_str) == Some("active")
        && seller_active
        && measured
        && visible > 0.0;
    let buyable = real
        && listing
            .get("seller_listing_availability_status")
            .and_then(Value::as_str)
            == Some("available")
        && seller_active;
    let public: Map<String, Value> = PUBLIC_LISTING_FIELDS
        .iter()
        .filter_map(|field| {
            listing
                .get(*field)
                .map(|v| ((*field).to_owned(), v.clone()))
        })
        .collect();
    let change = |entity: &str, upsert: bool| {
        if upsert {
            json!({"op": "upsert", "entity": entity, "id": listing_id, "value": public})
        } else {
            json!({"op": "remove", "entity": entity, "id": listing_id})
        }
    };
    Ok(projection_patch(
        topics,
        vec![
            change("discovery.marketListing", buyable),
            change("discovery.publicListingDetail", real),
            json!({"op": "summary", "entity": "discovery.marketSummary", "id": catalog, "value": summary}),
        ],
    ))
}

/// `emitListingPatch`.
pub async fn emit_listing_patch(
    handler: &Handler<'_>,
    row: &Fact,
    listing_id: &str,
) -> Result<(), Error> {
    let rows = query(handler, LISTING, &[Bind::text(listing_id)]).await?;
    let Some(listing) = loaded(&rows)? else {
        return Ok(());
    };
    let catalog = text(&listing, "catalog_catalog_item_id")?;
    execute(handler, SEARCH_SIGNALS_LOCK, &[Bind::text(catalog)]).await?;
    execute(handler, SEARCH_SIGNALS, &[Bind::text(catalog)]).await?;
    let topics = [
        PUBLIC_MARKET.to_owned(),
        item_topic(catalog),
        listing_topic(text(&listing, "listing_id")?),
        account_topic(text(&listing, "account_id")?),
    ];
    let summary = summary(handler, catalog).await?;
    let patch = listing_patch(&topics, &listing, summary)?;
    emit(handler, row, &format!("listing:{listing_id}"), &patch).await
}

/// `createDiscoveryOfferPatch` over a loaded offer row.
fn offer_patch(offer: &Map<String, Value>) -> Result<Value, Error> {
    let offer_id = text(offer, "offer_id")?;
    let catalog = text(offer, "catalog_catalog_item_id")?;
    let away = match offer.get("buyer_offers_away") {
        None | Some(Value::Null) => false,
        Some(v) => v.as_bool().ok_or(Error::State)?,
    };
    let version = match offer.get("offer_stream_version") {
        None | Some(Value::Null) => 1,
        Some(v) => v.as_i64().ok_or(Error::State)?,
    };
    let visible = offer.get("status").and_then(Value::as_str) == Some("submitted")
        && active_or_missing(offer.get("buyer_account_status"))
        && !away
        && !matches!(offer.get("price_currency_code"), Some(Value::Null))
        && version > 0;
    let change = if visible {
        json!({"op": "upsert", "entity": "discovery.buyerOffer", "id": offer_id, "value": offer})
    } else {
        json!({"op": "remove", "entity": "discovery.buyerOffer", "id": offer_id})
    };
    Ok(projection_patch(
        &[PUBLIC_MARKET.to_owned(), item_topic(catalog)],
        vec![change],
    ))
}

/// `emitOfferPatch`.
pub async fn emit_offer_patch(
    handler: &Handler<'_>,
    row: &Fact,
    offer_id: &str,
    patch_key: &str,
) -> Result<(), Error> {
    let rows = query(handler, OFFER, &[Bind::text(offer_id)]).await?;
    let Some(offer) = loaded(&rows)? else {
        return Ok(());
    };
    emit(handler, row, patch_key, &offer_patch(&offer)?).await
}

/// `emitBuyerOfferPatches`: the buyer's submitted offers in keyset pages.
pub async fn emit_buyer_offer_patches(
    handler: &Handler<'_>,
    row: &Fact,
    account: &Bind,
    prefix: &str,
) -> Result<(), Error> {
    let mut cursor = String::new();
    loop {
        let page = ids(&query(
            handler,
            BUYER_OFFERS,
            &[account.clone(), Bind::text(&cursor)],
        )
        .await?)?;
        for id in &page {
            emit_offer_patch(handler, row, id, &format!("{prefix}:{id}")).await?;
        }
        match page.last() {
            Some(last) if page.len() >= PAGE => cursor = last.clone(),
            _ => return Ok(()),
        }
    }
}

/// `emitAccountMarketPatches` (`emitAccountReputationPatches`).
pub async fn emit_account_market_patches(
    handler: &Handler<'_>,
    row: &Fact,
    account: &Bind,
) -> Result<(), Error> {
    let mut cursor = String::new();
    loop {
        let page = ids(&query(
            handler,
            ACCOUNT_LISTINGS,
            &[account.clone(), Bind::text(&cursor)],
        )
        .await?)?;
        for id in &page {
            emit_listing_patch(handler, row, id).await?;
        }
        match page.last() {
            Some(last) if page.len() >= PAGE => cursor = last.clone(),
            _ => break,
        }
    }
    emit_buyer_offer_patches(handler, row, account, "offer").await
}

/// `emitSellerListingPatches`: the seller's active listings, in the order the
/// server returns them.
pub async fn emit_seller_listing_patches(
    handler: &Handler<'_>,
    row: &Fact,
    account: Bind,
) -> Result<(), Error> {
    let listings = ids(&query(
        handler,
        SELLER_ACTIVE_LISTINGS,
        &[account, Bind::text("active")],
    )
    .await?)?;
    for id in &listings {
        emit_listing_patch(handler, row, id).await?;
    }
    Ok(())
}

/// `refreshGoogleShoppingListing`.
pub async fn refresh_feed_row(
    handler: &mut Handler<'_>,
    row: &Fact,
    listing_id: &str,
    reason: &'static str,
    indexing: bool,
) -> Result<(), Error> {
    chase_sets_discovery_feed_row_runner::postgres::refresh_listing(
        handler,
        listing_id,
        reason,
        &row.recorded_at,
        indexing,
    )
    .await
    .map(drop)
}

/// `refreshGoogleShoppingSellerListings`.
pub async fn refresh_seller_feed_rows(
    handler: &mut Handler<'_>,
    row: &Fact,
    account: Bind,
    reason: &'static str,
    indexing: bool,
) -> Result<(), Error> {
    let listings = ids(&query(handler, SELLER_LISTINGS, &[account]).await?)?;
    for id in &listings {
        refresh_feed_row(handler, row, id, reason, indexing).await?;
    }
    Ok(())
}

/// `rememberSlugRedirect`: nothing for a missing or empty previous slug, or
/// an unchanged one.
pub async fn remember_slug_redirect(
    handler: &Handler<'_>,
    kind: &str,
    entity_id: Bind,
    previous: Option<&str>,
    next: &str,
    updated_at: &str,
) -> Result<(), Error> {
    let Some(previous) = previous.filter(|p| !p.is_empty() && *p != next) else {
        return Ok(());
    };
    execute(
        handler,
        SLUG_REDIRECT,
        &[
            Bind::text(kind),
            Bind::text(previous),
            entity_id,
            Bind::text(next),
            Bind::text(updated_at),
        ],
    )
    .await
    .map(drop)
}
