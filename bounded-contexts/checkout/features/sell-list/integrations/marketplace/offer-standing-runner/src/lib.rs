//! The leased Checkout buyer offer-standing replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Marketplace availability fact
//! becomes the incumbent `buildCheckoutBuyerOfferStandingHandlers` upsert with
//! the values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.offer-standing-projection";
pub const PROJECTION: &str = "checkout.offer-standing-projection";
pub const CHECKPOINT: &str = "checkout.offer-standing-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:checkout.checkout.offer-standing-projection";
pub const DISABLED: &str = "marketplace.seller-listing-availability.offers-disabled";
pub const ENABLED: &str = "marketplace.seller-listing-availability.offers-enabled";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [DISABLED, ENABLED];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["checkout_buyer_offer_standing"];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_buyer_offer_standing";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "checkout",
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
    rejected: "offer standing mutation rejected",
    interrupted: "offer standing transaction interrupted",
};

/// The standing upsert. An older or repeated stream version leaves the row.
pub const STANDING: &str =
    "INSERT INTO checkout_buyer_offer_standing (account_id, offers_away, away_stream_version)
       VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET
         offers_away = EXCLUDED.offers_away, away_stream_version = EXCLUDED.away_stream_version
       WHERE checkout_buyer_offer_standing.away_stream_version < EXCLUDED.away_stream_version";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// An `accountId` array, which node-postgres sends as a PostgreSQL array
    /// literal. This port does not build those; the group stalls until an
    /// operator hands it back to the incumbent.
    ArrayBind,
    /// An `accountId` object, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until an
    /// operator hands it back to the incumbent.
    ObjectBind,
}

/// The standing upsert for an availability fact, or `None` for another
/// type: offers away when disabled, back when enabled.
pub fn standing(row: &Fact) -> Result<Option<Statement>, Refusal> {
    let away = match row.kind.as_str() {
        DISABLED => true,
        ENABLED => false,
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Refusal::Data)?;
    Ok(Some(Statement {
        sql: STANDING,
        values: vec![
            bind(data.get("accountId"))?,
            Some(away.to_string()),
            Some(row.version.to_string()),
        ],
    }))
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
fn bind(value: Option<&Value>) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind),
    })
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
