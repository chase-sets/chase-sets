//! The leased Inventory channel stock allocation replay pass. No bootstrap,
//! wake, readiness or recovery: the incumbent resets this group by truncating
//! its owned table, which the shared runner does not reproduce yet.
use chase_sets_inventory_channel_allocation_projection::{
    CHECKPOINT, EVENT_TYPE, Event, PROJECTION, Refusal, SUBSCRIPTION, Statement, plan,
};
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;

pub const LEASE: &str = "projection-group:inventory.inventory-channel-stock-allocation-projection";
pub const EVENT_TYPES: [&str; 1] = [EVENT_TYPE];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "inventory",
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
    rejected: "channel stock allocation mutation rejected",
    interrupted: "channel stock allocation transaction interrupted",
};

/// The stored fact as the incumbent handler receives it, and its one write.
pub fn statement(row: &Fact) -> Result<Option<Statement>, Refusal> {
    plan(&Event {
        event_type: row.kind.clone(),
        stream_version: row.version as f64,
        data: row.payload.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fact(kind: &str, payload: serde_json::Value) -> Fact {
        Fact {
            id: "evt_1".into(),
            stream: "inventory.channel-stock-allocation-inv_1".into(),
            version: 3,
            position: 9,
            kind: kind.into(),
            payload,
            recorded_at: "2026-12-01T00:00:00.000Z".into(),
        }
    }

    #[test]
    fn the_replay_names_the_incumbent_group() {
        assert!(REPLAY.valid());
        assert_eq!(
            REPLAY.checkpoint,
            "inventory-channel-stock-allocation-projection:inventory:v1"
        );
    }

    #[test]
    fn a_stored_fact_plans_with_its_stream_version() {
        let planned = statement(&fact(EVENT_TYPE, json!({"mode": "shared-pool"})))
            .unwrap()
            .unwrap();
        assert_eq!(planned.values[2].as_deref(), Some("shared-pool"));
        assert_eq!(planned.values[5].as_deref(), Some("3"));
        assert_eq!(statement(&fact("inventory.other", json!({}))), Ok(None));
    }
}
