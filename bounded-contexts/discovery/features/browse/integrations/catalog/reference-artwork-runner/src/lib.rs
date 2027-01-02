//! The leased Discovery reference artwork replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Catalog fact becomes the incumbent
//! `buildDiscoveryReferenceArtworkProjectionHandlers` upsert of one Reference
//! Record's logo and symbol. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "discovery.catalog-reference-artwork";
pub const PROJECTION: &str = "discovery-reference-artwork-projection";
pub const CHECKPOINT: &str = "discovery-reference-artwork-projection:catalog:v1";
pub const LEASE: &str = "projection-group:discovery.discovery-reference-artwork-projection";
pub const ARTWORK_SET: &str = "catalog.reference-artwork.set";
pub const EVENT_TYPES: [&str; 1] = [ARTWORK_SET];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["discovery_reference_artwork"];
pub const TRUNCATE: &str = "TRUNCATE TABLE discovery_reference_artwork";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "discovery",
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
    rejected: "reference artwork mutation rejected",
    interrupted: "reference artwork transaction interrupted",
};

pub const UPSERT: &str =
    "INSERT INTO discovery_reference_artwork (reference_record_id, logo, symbol)
         VALUES ($1, $2::jsonb, $3::jsonb)
         ON CONFLICT (reference_record_id) DO UPDATE SET logo = EXCLUDED.logo, symbol = EXCLUDED.symbol";

/// What the upsert binds, each as the text node-postgres sends. `None` is SQL
/// NULL: no picture, or an id the payload lacks, which the table refuses.
#[derive(Debug, PartialEq, Eq)]
pub struct Artwork {
    pub id: Option<String>,
    pub logo: Option<String>,
    pub symbol: Option<String>,
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such a
/// row before any handler runs, so its group stalls on it too.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// The row an artwork fact keeps, or `None` for another type.
pub fn artwork(row: &Fact) -> Result<Option<Artwork>, NotAnObject> {
    if row.kind != ARTWORK_SET {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    Ok(Some(Artwork {
        id: js::bound(data.get("referenceRecordId")),
        logo: shown(data.get("logo")),
        symbol: shown(data.get("symbol")),
    }))
}

/// `shown`: nothing for a picture JavaScript counts as false, and otherwise
/// the JSON text of the three members a page shows, without one that is missing.
fn shown(picture: Option<&Value>) -> Option<String> {
    let picture = picture?;
    let absent = match picture {
        Value::Null => true,
        Value::Bool(value) => !value,
        Value::Number(value) => value.as_f64() == Some(0.0),
        Value::String(value) => value.is_empty(),
        Value::Array(_) | Value::Object(_) => false,
    };
    if absent {
        return None;
    }
    let members: Map<String, Value> = ["url", "width", "height"]
        .into_iter()
        .filter_map(|name| Some((name.to_owned(), picture.get(name)?.clone())))
        .collect();
    Some(js::stringify(&Value::Object(members)))
}
