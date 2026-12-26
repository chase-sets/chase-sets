//! A package the seller shipped, as eBay hears about it for one order
//! (`domain/shipped.ts`).
use crate::orders::{Trouble, record};
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};

/// How long to keep trying while eBay cannot be reached, before its seller is told.
pub const PATIENCE: i64 = 3 * 24 * 60 * 60_000;

/// `EbayShipment`
#[derive(Debug, Clone, PartialEq)]
pub struct Shipment {
    pub order: String,
    pub carrier: String,
    pub tracking: String,
    pub shipped_at: i64,
    /// What the package held, as eBay names its lines, from a jsonb column.
    pub lines: Value,
}

/// Why eBay will not take a shipment, however often it is sent as it is
/// (`EbayShipmentRefusal`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    NotConnected,
    PermissionNeeded,
    OrderNotFound,
    Refused,
    /// eBay could not be reached for days.
    Unavailable,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotConnected => "not-connected",
            Self::PermissionNeeded => "permission-needed",
            Self::OrderNotFound => "order-not-found",
            Self::Refused => "refused",
            Self::Unavailable => "unavailable",
        }
    }
}

/// `JSON.stringify` of what was kept as jsonb, which has an object's shorter names first.
fn kept(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            format!("[{}]", items.iter().map(kept).collect::<Vec<_>>().join(","))
        }
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.iter().collect();
            fields.sort_by(|(one, _), (other, _)| {
                one.len().cmp(&other.len()).then_with(|| one.cmp(other))
            });
            let fields = fields
                .into_iter()
                .map(|(name, value)| format!("{}:{}", json!(name), kept(value)));
            format!("{{{}}}", fields.collect::<Vec<_>>().join(","))
        }
        value => js::stringify(value),
    }
}

/// eBay takes letters and digits only.
fn plain(tracking: &str) -> String {
    let kept = tracking.chars().filter(char::is_ascii_alphanumeric);
    kept.collect::<String>().to_ascii_uppercase()
}

impl Shipment {
    /// The bytes eBay is sent (`ebayShipmentBody`). None for a time no text is written for.
    pub fn body(&self) -> Option<String> {
        Some(format!(
            r#"{{"lineItems":{},"shippedDate":{},"shippingCarrierCode":{},"trackingNumber":{}}}"#,
            kept(&self.lines),
            json!(time::iso(self.shipped_at)?),
            json!(self.carrier),
            json!(plain(&self.tracking)),
        ))
    }

    /// Whether eBay already lists this package among an order's (`ebayListsShipment`).
    pub fn listed(&self, answer: &Value) -> Result<bool, Trouble> {
        let listed = match record(answer)?.get("fulfillments") {
            None => return Ok(false),
            Some(listed) => listed.as_array().ok_or(Trouble::Unreadable)?,
        };
        let sent = plain(&self.tracking);
        for shipment in listed {
            let tracking = record(shipment)?.get("shipmentTrackingNumber");
            if tracking
                .and_then(Value::as_str)
                .is_some_and(|tracking| plain(tracking) == sent)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }
}
