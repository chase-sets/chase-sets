use chase_sets_bounded_context_runtime::{ApplicationEvent, SubscriptionEvent};
use chase_sets_discovery_category_projection::{CatalogTransportEvent, DecodeError, Plan};
use serde_json::{Value, json};

pub(crate) struct Fact {
    pub id: String,
    pub stream: String,
    pub version: i64,
    pub position: i64,
    pub kind: String,
    pub payload: Value,
    pub recorded_at: String,
}
impl SubscriptionEvent for Fact {
    fn application_identity(&self) -> ApplicationEvent<'_> {
        ApplicationEvent {
            id: &self.id,
            stream_id: &self.stream,
            stream_version: self.version,
            global_position: self.position,
            event_type: &self.kind,
        }
    }
}
impl Fact {
    pub fn plan(&self) -> Result<Plan, DecodeError> {
        serde_json::from_value::<CatalogTransportEvent>(json!({
            "type":self.kind,"streamId":self.stream,"data":self.payload,"timing":{"recordedAt":self.recorded_at}
        })).map_err(|_| DecodeError::InvalidPayload("envelope"))?.plan()
    }
}
