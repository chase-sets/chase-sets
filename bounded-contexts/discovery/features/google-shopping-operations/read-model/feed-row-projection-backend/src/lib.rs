//! Catalog facts to Google Shopping feed rows, on a caller-owned transaction.
//! Unwired: this crate opens no session, owns no lease and advances no checkpoint.
pub mod apply;
pub mod js;
pub mod row;

use serde_json::Value;

pub const EVENT_TYPES: [&str; 12] = [
    "catalog.catalog-item.created",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.field-value-cleared",
    "catalog.catalog-item.published",
    "catalog.catalog-item.metadata-revised",
    "catalog.catalog-item.display-identity-resolved",
    "catalog.catalog-item.image-urls-set",
    "catalog.catalog-item.product-asset-sets-set",
    "catalog.catalog-item.image-fallback-set",
    "catalog.catalog-item.image-fallback-cleared",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
];

const ITEM_STREAM_PREFIX: &str = "catalog.item-";

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    UnknownEvent,
    WrongStream,
    InvalidPayload(&'static str),
}

/// Refresh every listing of one catalog item, recording `reason` for the
/// incremental sync at the event's recorded time.
#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    pub catalog_item_id: String,
    pub reason: &'static str,
    pub requested_at: String,
}

/// Decode a Catalog transport event. Created and display facts name their item
/// in the payload, which must be text; the others strip the exact stream prefix
/// and never read the payload.
pub fn plan(event: &Value) -> Result<Plan, DecodeError> {
    let fields = event
        .as_object()
        .ok_or(DecodeError::InvalidPayload("event"))?;
    let text = |key: &'static str| {
        fields
            .get(key)
            .and_then(Value::as_str)
            .ok_or(DecodeError::InvalidPayload(key))
    };
    let event_type = text("type")?;
    let requested_at = fields
        .get("timing")
        .and_then(Value::as_object)
        .and_then(|timing| timing.get("recordedAt"))
        .and_then(Value::as_str)
        .ok_or(DecodeError::InvalidPayload("recordedAt"))?
        .to_owned();
    let payload = |key: &'static str| {
        fields
            .get("data")
            .and_then(Value::as_object)
            .and_then(|data| data.get(key))
            .and_then(Value::as_str)
            .ok_or(DecodeError::InvalidPayload(key))
    };
    let stream = || {
        fields
            .get("streamId")
            .and_then(Value::as_str)
            .and_then(|id| id.strip_prefix(ITEM_STREAM_PREFIX))
            .ok_or(DecodeError::WrongStream)
    };
    let (id, reason) = match event_type.strip_prefix("catalog.catalog-item.") {
        Some("created") => (payload("itemId")?, "catalog"),
        Some("display-identity-resolved") => (payload("catalogItemId")?, "catalog"),
        Some("field-value-set" | "field-value-cleared" | "metadata-revised") => {
            (stream()?, "catalog")
        }
        Some("published" | "retired" | "archived") => (stream()?, "eligibility"),
        Some(
            "image-urls-set"
            | "product-asset-sets-set"
            | "image-fallback-set"
            | "image-fallback-cleared",
        ) => (stream()?, "image"),
        _ => return Err(DecodeError::UnknownEvent),
    };
    Ok(Plan {
        catalog_item_id: id.to_owned(),
        reason,
        requested_at,
    })
}

/// `isGoogleShoppingMarketplaceIndexingEnabled` over `CHASE_SETS_MARKETPLACE_INDEXING`.
pub fn indexing_enabled(value: Option<&str>) -> bool {
    let value = value.map(|v| js::trim(v).to_lowercase());
    !matches!(value.as_deref(), Some("0" | "false" | "no" | "off"))
}

#[cfg(test)]
mod tests;
