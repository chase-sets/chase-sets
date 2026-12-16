use crate::{
    ORDERING, ORDERING_EVENT_TYPES, ORDERING_ORDER, PAYMENTS, PAYMENTS_EVENT_TYPES, PAYMENTS_ORDER,
};
use chase_sets_projection_runner::{Cascades, Replay};
use serde_json::{Value, json};

const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            r["projectionName"] == json!(replay.projection)
                && r["sourceContextName"] == json!(replay.source)
        })
        .collect();
    let [s] = found.as_slice() else {
        panic!("one {} runner", replay.source);
    };
    s
}

#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (ORDERING, &ORDERING_EVENT_TYPES[..], ORDERING_ORDER),
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let handlers: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        assert_eq!(handlers, events.iter().collect::<Vec<_>>());
    }
    assert!(ORDERING_ORDER < PAYMENTS_ORDER);

    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(ORDERING.projection))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one affected line amount group");
    };
    assert_eq!(group["sourceContextNames"], json!([ORDERING.source, PAYMENTS.source]));
    assert!(group["projectionRevision"].is_null());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    let subscriptions = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(ORDERING.projection))
        .count();
    assert_eq!(subscriptions, 2);
}
