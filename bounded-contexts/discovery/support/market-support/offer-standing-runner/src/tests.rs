use crate::{EVENT_TYPES, OWNED_TABLES, REPLAY, TRUNCATE};
use chase_sets_projection_runner::Cascades;
use serde_json::{Value, json};

const CONTRACT: &str = include_str!("../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../context.json");

#[test]
fn replays_the_incumbent_subscription() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["projectionName"] == json!(REPLAY.projection))
        .collect();
    let [s] = found.as_slice() else {
        panic!("one offer standing runner");
    };
    assert!(REPLAY.valid());
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(s["checkpointBatchSize"], json!(100));
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(REPLAY.event_types, EVENT_TYPES);

    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(REPLAY.projection))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one offer standing group");
    };
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert!(group["projectionRevision"].is_null());
    assert_eq!(group["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}
