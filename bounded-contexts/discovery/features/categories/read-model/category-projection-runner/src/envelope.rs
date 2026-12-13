use chase_sets_discovery_category_projection::{CatalogTransportEvent, DecodeError, Plan};
pub(crate) use chase_sets_projection_runner::Fact;
use serde_json::json;

pub(crate) fn plan(row: &Fact) -> Result<Plan, DecodeError> {
    serde_json::from_value::<CatalogTransportEvent>(json!({
            "type":row.kind,"streamId":row.stream,"data":row.payload,"timing":{"recordedAt":row.recorded_at}
        })).map_err(|_| DecodeError::InvalidPayload("envelope"))?.plan()
}
