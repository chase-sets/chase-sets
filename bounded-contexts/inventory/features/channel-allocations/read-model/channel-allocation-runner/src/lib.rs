//! The leased Inventory channel stock allocation replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. See the README for what it does not cover.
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
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["inventory_channel_stock_allocations"];
pub const TRUNCATE: &str = "TRUNCATE TABLE inventory_channel_stock_allocations";
/// The incumbent subscription's `streamPrefixes`.
pub const STREAM_PREFIXES: &[&str] = &["inventory."];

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
            occurred_at: "2026-12-01T00:00:00.000Z".into(),
            trace_id: None,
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

    /// The replay is the incumbent subscription as Inventory's worker graph
    /// declares it, so a change there fails here.
    #[test]
    fn the_replay_matches_the_worker_graph_contract() {
        let contract: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../../tests/worker-graph.contract.json"
        ))
        .unwrap();
        let found: Vec<&serde_json::Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(REPLAY.source));
        assert_eq!(s["targetContextName"], json!(REPLAY.target));
        assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
        assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(REPLAY.checkpoint_stride.get())
        );
        assert!(matches!(REPLAY.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
        assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
        assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(1));
    }

    /// The incumbent group resets by truncating its own table, as this
    /// runner's recovery does.
    #[test]
    fn the_group_declares_a_truncating_reset() {
        let context: serde_json::Value =
            serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
        let groups: Vec<&serde_json::Value> = context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
        assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
        assert_eq!(
            TRUNCATE,
            format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
        );
        assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
        // No declared revision is revision 1, which REPLAY.revision pins.
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(REPLAY.revision, 1);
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
