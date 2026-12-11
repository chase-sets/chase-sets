//! The signed-in Discovery product-alert list. No actor resolution or connection ownership.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use time::OffsetDateTime;

const LIST: &str = "SELECT
       alert_id,
       account_id,
       market_side,
       catalog_catalog_item_id,
       product_id,
       selected_options,
       product_summary,
       threshold_amount,
       threshold_currency_code,
       status,
       created_at,
       updated_at
     FROM discovery_product_alert_pages
     WHERE account_id = $1
       AND ($2::boolean OR status != 'deleted')
     ORDER BY updated_at DESC, alert_id DESC";

pub struct ListRead<'a> {
    account_id: &'a str,
}

pub struct ResolvedActor<'a> {
    pub account_id: &'a str,
    pub permissions: &'a [String],
}

#[derive(Debug, PartialEq, Eq)]
pub enum Denied {
    NoActor,
    MissingPermission,
}

impl Denied {
    pub const fn problem(&self) -> (u16, &'static str, &'static str) {
        match self {
            Self::NoActor => (
                401,
                "authentication_required",
                "discovery.features.productAlerts.api.route.sign.in.to.manage.product.alerts",
            ),
            Self::MissingPermission => (
                403,
                "authorization_forbidden",
                "discovery.features.productAlerts.api.route.account.cannot.manage.product.alerts",
            ),
        }
    }
}

pub fn for_actor(actor: Option<ResolvedActor<'_>>) -> Result<ListRead<'_>, Denied> {
    let actor = actor.ok_or(Denied::NoActor)?;
    if !actor.permissions.iter().any(|p| p == "accounts.view") {
        return Err(Denied::MissingPermission);
    }
    Ok(ListRead {
        account_id: actor.account_id,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum MarketSide {
    Listing,
    Offer,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Active,
    Paused,
    Deleted,
}

/// The driver supplies NUMERIC as decimal text and timestamps at the incumbent
/// JavaScript Date boundary, in UTC Unix milliseconds (not rounded seconds).
#[derive(Deserialize)]
pub struct PgRow {
    alert_id: String,
    account_id: String,
    market_side: MarketSide,
    catalog_catalog_item_id: String,
    product_id: String,
    selected_options: Value,
    product_summary: Option<String>,
    threshold_amount: Option<String>,
    threshold_currency_code: Option<String>,
    status: Status,
    created_at_ms: i64,
    updated_at_ms: i64,
}

#[derive(Debug, Eq, PartialEq)]
pub enum MappingError {
    UnexpectedRow,
    InvalidTimestamp,
}

#[derive(Serialize)]
pub struct Reply {
    items: Vec<Value>,
    total: usize,
    count: usize,
}

impl<'a> ListRead<'a> {
    pub const fn statement(&self) -> (&'static str, (&'a str, bool)) {
        (LIST, (self.account_id, false))
    }

    pub fn map(self, rows: Vec<PgRow>) -> Result<Reply, MappingError> {
        let items = rows
            .into_iter()
            .map(|row| self.map_row(row))
            .collect::<Result<Vec<_>, _>>()?;
        Ok(Reply {
            total: items.len(),
            count: items.len(),
            items,
        })
    }

    fn map_row(&self, row: PgRow) -> Result<Value, MappingError> {
        if row.account_id != self.account_id {
            return Err(MappingError::UnexpectedRow);
        }
        let status = match row.status {
            Status::Active => "active",
            Status::Paused => "paused",
            Status::Deleted => return Err(MappingError::UnexpectedRow),
        };
        // The TS mapper retains each selected object, including extra fields
        // and non-string values; it filters only by presence of the two keys.
        let mut selected_options = match row.selected_options {
            Value::Array(items) => items,
            _ => Vec::new(),
        };
        selected_options
            .retain(|entry| entry.get("dimensionId").is_some() && entry.get("optionId").is_some());
        Ok(serde_json::json!({
            "alert_id": row.alert_id,
            "account_id": row.account_id,
            "market_side": match row.market_side { MarketSide::Listing => "listing", MarketSide::Offer => "offer" },
            "catalog_catalog_item_id": row.catalog_catalog_item_id,
            "product_id": row.product_id,
            "selected_options": selected_options,
            "product_summary": row.product_summary,
            "threshold_amount": row.threshold_amount,
            "threshold_currency_code": row.threshold_currency_code,
            "status": status,
            "created_at": to_iso_string(row.created_at_ms)?,
            "updated_at": to_iso_string(row.updated_at_ms)?,
        }))
    }
}

fn to_iso_string(milliseconds: i64) -> Result<String, MappingError> {
    if !(-8_640_000_000_000_000..=8_640_000_000_000_000).contains(&milliseconds) {
        return Err(MappingError::InvalidTimestamp);
    }
    let utc = OffsetDateTime::from_unix_timestamp_nanos(i128::from(milliseconds) * 1_000_000)
        .map_err(|_| MappingError::InvalidTimestamp)?;
    let year = utc.year();
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+07}")
    };
    Ok(format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        u8::from(utc.month()),
        utc.day(),
        utc.hour(),
        utc.minute(),
        utc.second(),
        utc.millisecond(),
    ))
}
