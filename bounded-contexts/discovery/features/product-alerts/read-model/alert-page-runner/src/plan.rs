//! The incumbent handlers' statement and binds for one stored fact.
use crate::{CREATED, DELETED, PAUSED, RESUMED, STREAM_PREFIX};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

/// The incumbent's `upsertRow` text for the created handler.
pub const UPSERT_PAGE: &str = "INSERT INTO discovery_product_alert_pages (alert_id, account_id, market_side, catalog_catalog_item_id, product_id, selected_options, product_summary, threshold_amount, threshold_currency_code, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12) ON CONFLICT (alert_id) DO UPDATE SET account_id = EXCLUDED.account_id, market_side = EXCLUDED.market_side, catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id, product_id = EXCLUDED.product_id, selected_options = EXCLUDED.selected_options, product_summary = EXCLUDED.product_summary, threshold_amount = EXCLUDED.threshold_amount, threshold_currency_code = EXCLUDED.threshold_currency_code, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at";

/// The incumbent's `transitionStatus` text for the other three handlers.
pub const TRANSITION_PAGE: &str =
    "UPDATE discovery_product_alert_pages SET status = $1, updated_at = $2 WHERE alert_id = $3";

/// A bind as node-postgres sends the incumbent's value: SQL NULL for null or
/// undefined, a string as text, and the selected options as their
/// `JSON.stringify` text.
#[derive(Debug, PartialEq, Eq)]
pub enum Bind<'a> {
    Null,
    Text(&'a str),
    Json(String),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Statement<'a> {
    pub sql: &'static str,
    pub values: Vec<Bind<'a>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// The incumbent's `extractIdFromStreamId` throws, which quarantines the
    /// stream on both sides.
    WrongStream,
    /// A payload or field the incumbent may still apply (node-postgres sends a
    /// number's or boolean's text): the runner stalls rather than guess.
    Payload,
    Field(&'static str),
}

/// The one statement a fact applies, if any.
pub fn plan(fact: &Fact) -> Result<Option<Statement<'_>>, Refusal> {
    let status = match fact.kind.as_str() {
        CREATED => return created(fact).map(Some),
        PAUSED => "paused",
        RESUMED => "active",
        DELETED => "deleted",
        _ => return Ok(None),
    };
    let id = fact
        .stream
        .strip_prefix(STREAM_PREFIX)
        .ok_or(Refusal::WrongStream)?;
    Ok(Some(Statement {
        sql: TRANSITION_PAGE,
        values: vec![
            Bind::Text(status),
            Bind::Text(&fact.recorded_at),
            Bind::Text(id),
        ],
    }))
}

fn created(fact: &Fact) -> Result<Statement<'_>, Refusal> {
    // The incumbent's page read refuses a payload that is not an object.
    let data = fact.payload.as_object().ok_or(Refusal::Payload)?;
    let text = |key| text(data, key);
    // `Array.isArray(data.selectedOptions) ? data.selectedOptions : []`
    let options = match data.get("selectedOptions") {
        Some(Value::Array(items)) => js::stringify(&Value::Array(items.clone())),
        _ => "[]".to_owned(),
    };
    Ok(Statement {
        sql: UPSERT_PAGE,
        values: vec![
            text("alertId")?,
            text("accountId")?,
            text("marketSide")?,
            text("catalogItemId")?,
            text("productId")?,
            Bind::Json(options),
            text("productSummary")?,
            text("thresholdAmount")?,
            // `data.thresholdCurrencyCode ?? null`
            text("thresholdCurrencyCode")?,
            Bind::Text("active"),
            Bind::Text(&fact.recorded_at),
            Bind::Text(&fact.recorded_at),
        ],
    })
}

fn text<'a>(data: &'a Map<String, Value>, key: &'static str) -> Result<Bind<'a>, Refusal> {
    match data.get(key) {
        None | Some(Value::Null) => Ok(Bind::Null),
        Some(Value::String(s)) => Ok(Bind::Text(s)),
        Some(_) => Err(Refusal::Field(key)),
    }
}
