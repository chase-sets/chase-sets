//! The leased Pricing recommendation projection replay pass, its replay-only recovery
//! and the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fact becomes the statement of the incumbent
//! `buildPricingRecommendationProjectionHandlers` with node-postgres's binds over
//! the passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-recommendation-projection";
pub const PROJECTION: &str = "pricing-recommendation-projection";
pub const CHECKPOINT: &str = "pricing-recommendation-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-recommendation-projection";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 6] = [
    "pricing.market-price-snapshot.recorded",
    "pricing.recommendation.applied",
    "pricing.recommendation.dismissed",
    "pricing.recommendation.failed",
    "pricing.recommendation.proposed",
    "pricing.recommendation.published",
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["pricing."];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
    target: "pricing",
    version: 1,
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
    rejected: "pricing recommendation mutation rejected",
    interrupted: "pricing recommendation transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A market price recorded for a recommendation.
pub const RECORDED_SQL: &str = r#"INSERT INTO pricing_recommendation_pages (
           recommendation_id,
           catalog_catalog_item_id,
           seller_account_id,
           market_price_amount,
           market_currency,
           market_observed_at,
           recommended_list_amount,
           recommendation_reason,
           recommendation_published_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, NULL, $6)
         ON CONFLICT (recommendation_id)
         DO UPDATE SET
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           seller_account_id = EXCLUDED.seller_account_id,
           market_price_amount = EXCLUDED.market_price_amount,
           market_currency = EXCLUDED.market_currency,
           market_observed_at = EXCLUDED.market_observed_at,
           updated_at = EXCLUDED.updated_at"#;
/// A published list amount.
pub const PUBLISHED_SQL: &str = r#"UPDATE pricing_recommendation_pages
         SET recommended_list_amount = $2,
             recommendation_reason = $3,
             recommendation_published_at = $4,
             updated_at = $4
         WHERE recommendation_id = $1"#;
/// A proposal, which replaces the page and clears an earlier outcome.
pub const PROPOSED_SQL: &str = r#"INSERT INTO pricing_recommendation_pages (
           recommendation_id,
           catalog_catalog_item_id,
           seller_account_id,
           action_type,
           status,
           listing_id,
           inventory_item_id,
           market_price_amount,
           market_currency,
           market_signal_type,
           market_observed_at,
           current_price_amount,
           recommended_list_amount,
           recommendation_reason,
           quantity_cap,
           applied_listing_id,
           last_error,
           recommendation_published_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, 'proposed', $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, NULL, NULL, $10, $10)
         ON CONFLICT (recommendation_id)
         DO UPDATE SET
           catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
           seller_account_id = EXCLUDED.seller_account_id,
           action_type = EXCLUDED.action_type,
           status = EXCLUDED.status,
           listing_id = EXCLUDED.listing_id,
           inventory_item_id = EXCLUDED.inventory_item_id,
           market_price_amount = EXCLUDED.market_price_amount,
           market_currency = EXCLUDED.market_currency,
           market_signal_type = EXCLUDED.market_signal_type,
           market_observed_at = EXCLUDED.market_observed_at,
           current_price_amount = EXCLUDED.current_price_amount,
           recommended_list_amount = EXCLUDED.recommended_list_amount,
           recommendation_reason = EXCLUDED.recommendation_reason,
           quantity_cap = EXCLUDED.quantity_cap,
           applied_listing_id = NULL,
           last_error = NULL,
           recommendation_published_at = EXCLUDED.recommendation_published_at,
           updated_at = EXCLUDED.updated_at"#;
/// An applied recommendation.
pub const APPLIED_SQL: &str = r#"UPDATE pricing_recommendation_pages
         SET status = 'applied',
             applied_listing_id = $2,
             last_error = NULL,
             recommendation_published_at = $3,
             updated_at = $3
         WHERE recommendation_id = $1"#;
/// A failure, which an applied or dismissed recommendation ignores.
pub const FAILED_SQL: &str = r#"UPDATE pricing_recommendation_pages
          SET status = 'failed',
              last_error = $2,
              recommendation_published_at = $3,
              updated_at = $3
          WHERE recommendation_id = $1
            AND status NOT IN ('applied', 'dismissed')"#;
/// A dismissal.
pub const DISMISSED_SQL: &str = r#"UPDATE pricing_recommendation_pages
         SET status = 'dismissed',
             recommendation_published_at = $2,
             updated_at = $2
         WHERE recommendation_id = $1"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent handler itself never throws
/// over a parsed object payload; only PostgreSQL rejects its statements, which
/// quarantines the stream on both sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// An array or object where the incumbent binds a scalar. This port does
    /// not build node-postgres's text for one; the group stalls.
    Coercion(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(data: &Map<String, Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(name) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion(name)),
    })
}

/// The incumbent's statement for a handled fact, `None` for another type. No
/// statement has a version guard: the last fact applied wins.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let (sql, members): (_, &[&'static str]) = match row.kind.as_str() {
        "pricing.market-price-snapshot.recorded" => (
            RECORDED_SQL,
            &[
                "recommendationId",
                "catalogItemId",
                "sellerAccountId",
                "marketPriceAmount",
                "marketCurrency",
                "observedAt",
            ],
        ),
        "pricing.recommendation.published" => (
            PUBLISHED_SQL,
            &[
                "recommendationId",
                "recommendedListAmount",
                "reason",
                "publishedAt",
            ],
        ),
        "pricing.recommendation.proposed" => (
            PROPOSED_SQL,
            &[
                "recommendationId",
                "catalogItemId",
                "sellerAccountId",
                "actionType",
                "listingId",
                "inventoryItemId",
                "marketPriceAmount",
                "marketCurrency",
                "marketSignalType",
                "observedAt",
                "currentPriceAmount",
                "recommendedListAmount",
                "reason",
                "quantityCap",
            ],
        ),
        "pricing.recommendation.applied" => (
            APPLIED_SQL,
            &["recommendationId", "appliedListingId", "appliedAt"],
        ),
        "pricing.recommendation.failed" => (
            FAILED_SQL,
            &["recommendationId", "errorMessage", "failedAt"],
        ),
        "pricing.recommendation.dismissed" => (DISMISSED_SQL, &["recommendationId", "dismissedAt"]),
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let values = members
        .iter()
        .map(|name| bind(data, name))
        .collect::<Result<_, _>>()?;
    Ok(Some(Statement { sql, values }))
}
