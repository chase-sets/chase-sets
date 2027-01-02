//! The leased Pricing market input projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Marketplace listing or offer fact becomes the one
//! statement of the incumbent `buildPricingMarketplaceInputProjectionHandlers`,
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
#[path = "../../../../../repricing-engine/read-model/round-inputs-native/src/grading.rs"]
mod grading;

use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.market-input-projection";
pub const PROJECTION: &str = "pricing-market-input-projection";
pub const CHECKPOINT: &str = "pricing-market-input-projection:marketplace:v2";
pub const LEASE: &str = "projection-group:pricing.pricing-market-input-projection";
pub const LISTING_CREATED: &str = "marketplace.listing.created";
pub const LISTING_PRICE_UPDATED: &str = "marketplace.listing.price-updated";
pub const LISTING_CAP_UPDATED: &str = "marketplace.listing.quantity-cap-updated";
pub const LISTING_PUBLISHED: &str = "marketplace.listing.published";
pub const LISTING_PAUSED: &str = "marketplace.listing.paused";
pub const LISTING_AUTO_UNLISTED: &str = "marketplace.listing.auto-unlisted";
pub const LISTING_OPERATOR_UNLISTED: &str = "marketplace.listing.operator-unlisted";
pub const LISTING_WITHDRAWN: &str = "marketplace.listing.withdrawn";
pub const OFFER_SUBMITTED: &str = "marketplace.offer.submitted";
pub const OFFER_PRICE_UPDATED: &str = "marketplace.offer.price-updated";
pub const OFFER_PAUSED: &str = "marketplace.offer.paused";
pub const OFFER_RESUMED: &str = "marketplace.offer.resumed";
pub const OFFER_WITHDRAWN: &str = "marketplace.offer.withdrawn";
pub const OFFER_ACCEPTED: &str = "marketplace.offer.accepted";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 14] = [
    LISTING_CREATED,
    LISTING_PRICE_UPDATED,
    LISTING_CAP_UPDATED,
    LISTING_PUBLISHED,
    LISTING_PAUSED,
    LISTING_AUTO_UNLISTED,
    LISTING_OPERATOR_UNLISTED,
    LISTING_WITHDRAWN,
    OFFER_SUBMITTED,
    OFFER_PRICE_UPDATED,
    OFFER_PAUSED,
    OFFER_RESUMED,
    OFFER_WITHDRAWN,
    OFFER_ACCEPTED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "pricing_market_listing_inputs",
    "pricing_buyer_offer_inputs",
];
/// The stream prefixes the incumbent's `extractIdFromStreamId` calls require.
pub const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";
pub const OFFER_STREAM_PREFIX: &str = "marketplace.offer-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "pricing",
    version: 2,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "pricing market input mutation rejected",
    interrupted: "pricing market input transaction interrupted",
};

// The incumbent's statement templates, verbatim: node-postgres sends the
// template text as written.

/// `projectBuyerOfferStatus`: paused, resumed (submitted) and withdrawn.
pub const OFFER_STATUS_SQL: &str = r#"UPDATE pricing_buyer_offer_inputs
         SET status = $2,
             last_stream_version = $3,
             updated_at = $4
         WHERE offer_id = $1
           AND last_stream_version < $3"#;

/// `marketplace.listing.created`: a draft listing, newer versions only.
pub const LISTING_CREATED_SQL: &str = r#"INSERT INTO pricing_market_listing_inputs (
           listing_id,
           seller_account_id,
           inventory_item_id,
           catalog_catalog_item_id,
           product_id,
           price_amount,
           price_currency_code,
           quantity_cap,
           status,
           grading,
           created_at,
           pause_reason,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9, $10, NULL, $10, $11)
         ON CONFLICT (listing_id) DO UPDATE
         SET seller_account_id = EXCLUDED.seller_account_id,
             inventory_item_id = EXCLUDED.inventory_item_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_cap = EXCLUDED.quantity_cap,
             grading = EXCLUDED.grading,
             created_at = EXCLUDED.created_at,
             pause_reason = NULL,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_market_listing_inputs.last_stream_version < EXCLUDED.last_stream_version"#;

/// `marketplace.listing.price-updated`.
pub const LISTING_PRICE_SQL: &str = r#"UPDATE pricing_market_listing_inputs
         SET price_amount = $2,
             price_currency_code = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE listing_id = $1
           AND last_stream_version < $5"#;

/// `marketplace.listing.quantity-cap-updated`.
pub const LISTING_CAP_SQL: &str = r#"UPDATE pricing_market_listing_inputs
         SET quantity_cap = $2,
             updated_at = $3,
             last_stream_version = $4
         WHERE listing_id = $1
           AND last_stream_version < $4"#;

/// `marketplace.listing.published`.
pub const LISTING_PUBLISHED_SQL: &str = r#"UPDATE pricing_market_listing_inputs
         SET status = 'active',
             pause_reason = NULL,
             updated_at = $2,
             last_stream_version = $3
         WHERE listing_id = $1
           AND last_stream_version < $3"#;

/// `projectListingOffSale`: paused, and removed after reports or by an
/// operator.
pub const LISTING_PAUSED_SQL: &str = r#"UPDATE pricing_market_listing_inputs
         SET status = 'paused',
             pause_reason = $4,
             updated_at = $2,
             last_stream_version = $3
         WHERE listing_id = $1
           AND last_stream_version < $3"#;

/// `marketplace.listing.withdrawn`.
pub const LISTING_WITHDRAWN_SQL: &str = r#"UPDATE pricing_market_listing_inputs
         SET status = 'withdrawn',
             updated_at = $2,
             last_stream_version = $3
         WHERE listing_id = $1
           AND last_stream_version < $3"#;

/// `marketplace.offer.submitted`.
pub const OFFER_SUBMITTED_SQL: &str = r#"INSERT INTO pricing_buyer_offer_inputs (
           offer_id,
           buyer_account_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           price_amount,
           price_currency_code,
           quantity_requested,
           status,
           accepted_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, 'submitted', NULL, $8, $9)
         ON CONFLICT (offer_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_requested = EXCLUDED.quantity_requested,
             status = EXCLUDED.status,
             accepted_at = EXCLUDED.accepted_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_buyer_offer_inputs.last_stream_version < EXCLUDED.last_stream_version"#;

/// `marketplace.offer.price-updated`.
pub const OFFER_PRICE_SQL: &str = r#"UPDATE pricing_buyer_offer_inputs
         SET price_amount = $2,
             price_currency_code = $3,
             updated_at = $4,
             last_stream_version = $5
         WHERE offer_id = $1
           AND last_stream_version < $5"#;

/// `marketplace.offer.accepted`.
pub const OFFER_ACCEPTED_SQL: &str = r#"INSERT INTO pricing_buyer_offer_inputs (
           offer_id,
           buyer_account_id,
           seller_account_id,
           catalog_catalog_item_id,
           product_id,
           price_amount,
           price_currency_code,
           quantity_requested,
           status,
           accepted_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'accepted', $9, $9, $10)
         ON CONFLICT (offer_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             price_amount = EXCLUDED.price_amount,
             price_currency_code = EXCLUDED.price_currency_code,
             quantity_requested = EXCLUDED.quantity_requested,
             status = EXCLUDED.status,
             accepted_at = EXCLUDED.accepted_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE pricing_buyer_offer_inputs.last_stream_version < EXCLUDED.last_stream_version"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
    /// The handler throws: a stream id without the listing or offer prefix
    /// (`extractIdFromStreamId`). Its strict-per-stream policy quarantines
    /// the stream, and so does this port.
    Poison(&'static str),
}

/// The incumbent's statement for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let recorded = || Some(row.recorded_at.clone());
    let version = || Some(row.version.to_string());
    // The handlers that read the stream id read it first in their values
    // array, so a foreign stream throws before any member is bound.
    let stream = |prefix: &str| {
        row.stream
            .strip_prefix(prefix)
            .map(|id| Some(id.to_owned()))
            .ok_or(Stop::Poison("streamId"))
    };
    let (sql, values) = match kind {
        OFFER_PAUSED | OFFER_RESUMED | OFFER_WITHDRAWN => {
            let status = match kind {
                OFFER_PAUSED => "paused",
                OFFER_RESUMED => "submitted",
                _ => "withdrawn",
            };
            (
                OFFER_STATUS_SQL,
                vec![
                    bind(data, "offerId")?,
                    Some(status.into()),
                    version(),
                    recorded(),
                ],
            )
        }
        LISTING_CREATED => (
            LISTING_CREATED_SQL,
            vec![
                bind(data, "listingId")?,
                bind(data, "accountId")?,
                bind(data, "inventoryItemId")?,
                bind(data, "catalogItemId")?,
                bind(data, "productId")?,
                bind(data, "priceAmount")?,
                bind(data, "priceCurrencyCode")?,
                bind(data, "quantityCap")?,
                // Keep the product form even when there is no grading certificate.
                Some(
                    if data
                        .get("productId")
                        .and_then(Value::as_str)
                        .is_some_and(grading::wrapped)
                    {
                        "sealed-wrapper"
                    } else if truthy(data.get("gradedCard")) {
                        "graded"
                    } else {
                        "raw"
                    }
                    .into(),
                ),
                recorded(),
                version(),
            ],
        ),
        LISTING_PRICE_UPDATED => (
            LISTING_PRICE_SQL,
            vec![
                stream(LISTING_STREAM_PREFIX)?,
                bind(data, "priceAmount")?,
                bind(data, "priceCurrencyCode")?,
                recorded(),
                version(),
            ],
        ),
        LISTING_CAP_UPDATED => (
            LISTING_CAP_SQL,
            vec![
                stream(LISTING_STREAM_PREFIX)?,
                bind(data, "quantityCap")?,
                recorded(),
                version(),
            ],
        ),
        LISTING_PUBLISHED => (
            LISTING_PUBLISHED_SQL,
            vec![stream(LISTING_STREAM_PREFIX)?, recorded(), version()],
        ),
        LISTING_PAUSED | LISTING_AUTO_UNLISTED | LISTING_OPERATOR_UNLISTED => {
            let listing = stream(LISTING_STREAM_PREFIX)?;
            // `data.reason ?? "seller"` for a pause. A removal has no pause
            // reason, and its own reason is not read.
            let reason = if kind == LISTING_PAUSED {
                bind(data, "reason")?.or_else(|| Some("seller".into()))
            } else {
                None
            };
            (
                LISTING_PAUSED_SQL,
                vec![listing, recorded(), version(), reason],
            )
        }
        LISTING_WITHDRAWN => (
            LISTING_WITHDRAWN_SQL,
            vec![stream(LISTING_STREAM_PREFIX)?, recorded(), version()],
        ),
        OFFER_SUBMITTED => (
            OFFER_SUBMITTED_SQL,
            vec![
                bind(data, "offerId")?,
                bind(data, "buyerAccountId")?,
                bind(data, "catalogItemId")?,
                bind(data, "productId")?,
                bind(data, "priceAmount")?,
                bind(data, "priceCurrencyCode")?,
                bind(data, "quantityRequested")?,
                recorded(),
                version(),
            ],
        ),
        OFFER_PRICE_UPDATED => (
            OFFER_PRICE_SQL,
            vec![
                stream(OFFER_STREAM_PREFIX)?,
                bind(data, "priceAmount")?,
                bind(data, "priceCurrencyCode")?,
                recorded(),
                version(),
            ],
        ),
        _ => (
            OFFER_ACCEPTED_SQL,
            vec![
                bind(data, "offerId")?,
                bind(data, "buyerAccountId")?,
                bind(data, "sellerAccountId")?,
                bind(data, "catalogItemId")?,
                bind(data, "productId")?,
                bind(data, "priceAmount")?,
                bind(data, "priceCurrencyCode")?,
                bind(data, "quantityRequested")?,
                bind(data, "acceptedAt")?,
                version(),
            ],
        ),
    };
    Ok(Some(Statement { sql, values }))
}

/// JavaScript truthiness of a payload member: `undefined`, null, false, zero
/// and the empty string are falsy; every other value, including an empty
/// array or object, is truthy. JSON has no NaN.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined (as the incumbent's `?? null`), a string as itself, and a number
/// or boolean as its `JSON.stringify` text (`String(n)` renders a finite
/// number the same way). An array (a PostgreSQL array literal) or an object
/// (its text in jsonb key order) is refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}
