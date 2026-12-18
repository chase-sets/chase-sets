//! The leased Inventory turnaround publication replay pass over Marketplace's
//! listing facts, its truncating reset-and-replay recovery and the operator's
//! blocked-stream retry. No bootstrap, wake or readiness. Each stored fact
//! becomes the incumbent `buildInventoryTurnaroundPublicationHandlers` write
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "inventory.turnaround-publication-projection";
pub const PROJECTION: &str = "inventory-turnaround-publication-projection";
pub const CHECKPOINT: &str = "inventory-turnaround-publication-projection:marketplace:v1";
pub const LEASE: &str = "projection-group:inventory.inventory-turnaround-publication-projection";
pub const CREATED: &str = "marketplace.listing.created";
pub const PUBLISHED: &str = "marketplace.listing.published";
pub const PAUSED: &str = "marketplace.listing.paused";
pub const AUTO_UNLISTED: &str = "marketplace.listing.auto-unlisted";
pub const OPERATOR_UNLISTED: &str = "marketplace.listing.operator-unlisted";
pub const WITHDRAWN: &str = "marketplace.listing.withdrawn";
/// The manifest's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [
    CREATED,
    PUBLISHED,
    PAUSED,
    AUTO_UNLISTED,
    OPERATOR_UNLISTED,
    WITHDRAWN,
];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "inventory_turnaround_listings",
    "inventory_turnaround_listing_states",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE inventory_turnaround_listings, inventory_turnaround_listing_states";
/// `turnaroundListingStateFact` takes a transition's listing from its stream.
pub const LISTING_STREAM_PREFIX: &str = "marketplace.listing-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "marketplace",
    target: "inventory",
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
    rejected: "turnaround publication mutation rejected",
    interrupted: "turnaround publication transaction interrupted",
};

pub const LISTING: &str = "INSERT INTO inventory_turnaround_listings (listing_id, item_id, account_id) VALUES ($1, $2, $3)
         ON CONFLICT (listing_id) DO NOTHING";

pub const STATE: &str = "INSERT INTO inventory_turnaround_listing_states (event_id, listing_id, stream_version, state, at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (event_id) DO NOTHING";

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
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's write for the stored fact: `None` for any other type, and
/// for a transition whose listing `turnaroundListingStateFact` cannot name.
pub fn statement(row: &Fact) -> Result<Option<Statement>, Refusal> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = &row.payload;
    if !data.is_object() {
        return Err(Refusal::Data);
    }
    let member = |name: &'static str| bind(data.get(name), name);
    if row.kind == CREATED {
        // `turnaroundListingFact`
        return Ok(Some(Statement {
            sql: LISTING,
            values: vec![
                member("listingId")?,
                member("inventoryItemId")?,
                member("accountId")?,
            ],
        }));
    }
    // `turnaroundListingStateFact`: only a publication reads its payload.
    let published = row.kind == PUBLISHED;
    let from_stream = || {
        row.stream
            .strip_prefix(LISTING_STREAM_PREFIX)
            .map(|id| Value::String(id.to_owned()))
    };
    // `payload?.listingId ?? streamListing`, then `if (!listingId) return null`.
    let listing = match data.get("listingId").filter(|_| published) {
        None | Some(Value::Null) => from_stream(),
        Some(value) => Some(value.clone()),
    };
    let Some(listing) = listing.filter(truthy) else {
        return Ok(None);
    };
    // `payload?.publishedAt ?? event.timing.occurredAt`
    let at = match data.get("publishedAt").filter(|_| published) {
        None | Some(Value::Null) => Some(row.occurred_at.clone()),
        Some(value) => bind(Some(value), "publishedAt")?,
    };
    Ok(Some(Statement {
        sql: STATE,
        values: vec![
            Some(row.id.clone()),
            bind(Some(&listing), "listingId")?,
            Some(row.version.to_string()),
            Some(if published { "active" } else { "inactive" }.to_owned()),
            at,
        ],
    }))
}

/// JavaScript truthiness of a JSON value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}
