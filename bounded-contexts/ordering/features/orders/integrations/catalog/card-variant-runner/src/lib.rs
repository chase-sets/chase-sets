//! The leased Ordering card variant replay pass, its replay-only recovery and the
//! operator's blocked-stream retry. No bootstrap, wake or readiness. Each stored
//! Catalog fact becomes the incumbent
//! `buildOrderingCatalogCardVariantProjectionHandlers` upsert of that fact's own
//! column. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "ordering.catalog-card-variant-projection";
pub const PROJECTION: &str = "ordering-catalog-card-variant-projection";
pub const CHECKPOINT: &str = "ordering-catalog-card-variant-projection:catalog:v1";
pub const LEASE: &str = "projection-group:ordering.ordering-catalog-card-variant-projection";
pub const BLUEPRINT_ASSIGNED: &str = "catalog.catalog-item.blueprint-assigned";
pub const FIELD_SET: &str = "catalog.catalog-item.field-value-set";
pub const FIELD_CLEARED: &str = "catalog.catalog-item.field-value-cleared";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [BLUEPRINT_ASSIGNED, FIELD_SET, FIELD_CLEARED];
/// The incumbent's `CATALOG_ITEM_STREAM_PREFIX`.
pub const ITEM_STREAM_PREFIX: &str = "catalog.item-";
/// `catalogSeedIds.fields.cardVariant`.
pub const CARD_VARIANT_FIELD: &str = "fld_seed_card_variant";
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["ordering_catalog_card_variants"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "ordering",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(500).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "card variant mutation rejected",
    interrupted: "card variant transaction interrupted",
};

/// `keep` for each of its two columns.
pub const KEEP_BLUEPRINT: &str =
    "INSERT INTO ordering_catalog_card_variants (catalog_item_id, blueprint_id)
       VALUES ($1, $2)
       ON CONFLICT (catalog_item_id) DO UPDATE SET blueprint_id = EXCLUDED.blueprint_id";
pub const KEEP_VARIANT: &str =
    "INSERT INTO ordering_catalog_card_variants (catalog_item_id, card_variant)
       VALUES ($1, $2)
       ON CONFLICT (catalog_item_id) DO UPDATE SET card_variant = EXCLUDED.card_variant";

/// The statement, the item it is of and the value it keeps: `None` is SQL NULL.
#[derive(Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub item: String,
    pub value: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it too.
    Data,
    /// The stream is not a catalog item's. The incumbent's handler throws,
    /// which quarantines the stream.
    Stream,
}

/// The upsert for a fact, or `None` for one that says nothing about a printing.
pub fn keep(row: &Fact) -> Result<Option<Statement>, Refusal> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Refusal::Data)?;
    let (sql, value) = match kind {
        BLUEPRINT_ASSIGNED => (KEEP_BLUEPRINT, data.get("blueprintId")),
        // A fact of another field is passed over before its stream is read.
        _ if data.get("fieldId").and_then(Value::as_str) != Some(CARD_VARIANT_FIELD) => {
            return Ok(None);
        }
        FIELD_SET => (KEEP_VARIANT, data.get("value")),
        _ => (KEEP_VARIANT, None),
    };
    let item = row
        .stream
        .strip_prefix(ITEM_STREAM_PREFIX)
        .ok_or(Refusal::Stream)?;
    Ok(Some(Statement {
        sql,
        item: item.to_owned(),
        value: text(value),
    }))
}

/// A string as it is stored, with the space around it, or nothing when it is blank.
fn text(value: Option<&Value>) -> Option<String> {
    let text = value?.as_str()?;
    (!js::trim(text).is_empty()).then(|| text.to_owned())
}
