use chase_sets_discovery_search_projection::{CatalogTransportEvent, DecodeError, Plan, Write};
pub(crate) use chase_sets_projection_runner::Fact;
use serde_json::json;

pub(crate) fn plan(row: &Fact) -> Result<Plan, DecodeError> {
    CatalogTransportEvent::try_from(json!({
        "type": row.kind,
        "streamId": row.stream,
        "globalPosition": row.position.to_string(),
        "data": row.payload,
        "timing": { "recordedAt": row.recorded_at },
    }))
    .map_err(|_| DecodeError::InvalidPayload("envelope"))?
    .plan()
}

/// Whether the event sets a Blueprint's rules, and nothing in it can keep it from being
/// applied.
pub(crate) fn sets_rules(row: &Fact) -> bool {
    plan(row).is_ok_and(|plan| matches!(plan.write, Write::ReplaceDimensions(_)))
        && !row.payload.to_string().contains("\\u0000")
}
