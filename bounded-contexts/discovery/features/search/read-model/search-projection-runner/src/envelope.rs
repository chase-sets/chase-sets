use chase_sets_discovery_search_projection::{CatalogTransportEvent, DecodeError, Plan};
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
