//! The leased Pricing market price estimate replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored estimate becomes the upsert of the
//! incumbent `buildPricingMarketEstimateProjectionHandlers` with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod js;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-market-price-estimate-projection";
pub const PROJECTION: &str = "pricing-market-price-estimate-projection";
pub const CHECKPOINT: &str = "pricing-market-price-estimate-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-market-price-estimate-projection";
pub const ESTIMATED: &str = "pricing.market-price.estimated";
/// The worker graph's event types, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [ESTIMATED];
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
    rejected: "market price estimate mutation rejected",
    interrupted: "market price estimate transaction interrupted",
};

pub const ESTIMATE_SQL: &str = r#"INSERT INTO pricing_market_price_estimates (
           catalog_catalog_item_id, product_id, estimate_version,
           window_started_at, window_ended_at,
           amount, currency_code, band_low_amount, band_high_amount, confidence,
           platform_verified_trade_count, platform_trade_count, external_comp_count,
           previous_amount, estimated_at, fresh_until, disclosure, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $15)
         ON CONFLICT (catalog_catalog_item_id, product_id) DO UPDATE SET
           estimate_version = EXCLUDED.estimate_version,
           window_started_at = EXCLUDED.window_started_at,
           window_ended_at = EXCLUDED.window_ended_at,
           amount = EXCLUDED.amount,
           currency_code = EXCLUDED.currency_code,
           band_low_amount = EXCLUDED.band_low_amount,
           band_high_amount = EXCLUDED.band_high_amount,
           confidence = EXCLUDED.confidence,
           platform_verified_trade_count = EXCLUDED.platform_verified_trade_count,
           platform_trade_count = EXCLUDED.platform_trade_count,
           external_comp_count = EXCLUDED.external_comp_count,
           previous_amount = EXCLUDED.previous_amount,
           estimated_at = EXCLUDED.estimated_at,
           fresh_until = EXCLUDED.fresh_until,
           disclosure = EXCLUDED.disclosure,
           updated_at = EXCLUDED.updated_at
         WHERE pricing_market_price_estimates.estimate_version < EXCLUDED.estimate_version"#;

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
    /// The handler throws: `data.window` or `data.inputs` is undefined or
    /// null, so reading its member is a TypeError, which quarantines the
    /// stream.
    Poison(&'static str),
    /// A payload array or object bound directly. node-postgres sends an
    /// array as a PostgreSQL array literal and an object as its
    /// `JSON.stringify` text in JavaScript's member order; this port builds
    /// neither, so the group stalls until an operator hands it back.
    Bind(&'static str),
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if row.kind != ESTIMATED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // The bind array reads `data.window.startedAt` before `data.inputs`;
    // either throw comes before the query, whatever the other members hold.
    let window = holder(data.get("window")).ok_or(Stop::Poison("window"))?;
    let inputs = holder(data.get("inputs")).ok_or(Stop::Poison("inputs"))?;
    // `data.band?.lowAmount ?? null`: an undefined or null band, or member,
    // binds NULL either way.
    let band = data.get("band").filter(|v| !v.is_null());
    let member = |name: &'static str| bind(data.get(name), name);
    Ok(Some(Statement {
        sql: ESTIMATE_SQL,
        values: vec![
            member("catalogItemId")?,
            member("productId")?,
            // `Number(data.estimateVersion)`, bound through `String`.
            Some(js::number_to_string(js::to_number(
                data.get("estimateVersion"),
            ))),
            bind(of(window, "startedAt"), "window.startedAt")?,
            bind(of(window, "endedAt"), "window.endedAt")?,
            member("amount")?,
            member("currencyCode")?,
            bind(band.and_then(|b| of(b, "lowAmount")), "band.lowAmount")?,
            bind(band.and_then(|b| of(b, "highAmount")), "band.highAmount")?,
            member("confidence")?,
            bind(
                of(inputs, "platformVerifiedTradeCount"),
                "inputs.platformVerifiedTradeCount",
            )?,
            bind(
                of(inputs, "platformTradeCount"),
                "inputs.platformTradeCount",
            )?,
            bind(of(inputs, "externalCompCount"), "inputs.externalCompCount")?,
            member("previousAmount")?,
            member("estimatedAt")?,
            member("freshUntil")?,
            member("disclosure")?,
        ],
    }))
}

/// A member's holder: `None` when it is undefined or null, whose member read
/// throws. Any other value has members only if it is an object.
fn holder(value: Option<&Value>) -> Option<&Value> {
    value.filter(|v| !v.is_null())
}

/// A member of a non-null holder. A string, number, boolean or array has no
/// member by these names, so it reads undefined.
fn of<'a>(holder: &'a Value, name: &str) -> Option<&'a Value> {
    holder.as_object().and_then(|o| o.get(name))
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects stall (see [`Stop::Bind`]).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(js::number_to_string(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(name)),
    })
}
