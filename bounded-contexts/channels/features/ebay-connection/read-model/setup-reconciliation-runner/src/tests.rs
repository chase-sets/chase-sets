use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-02T03:04:05.678Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

const SETUP: &str = "channels.ebay-seller-setup-chn_1";
const CONNECTION: &str = "channels.connection-chn_1";

fn print() -> String {
    format!("v1:{}", "0a".repeat(32))
}

fn policy(kind: &str) -> Value {
    json!({"policyType": kind, "policyId": "pol_1", "materialFingerprint": print()})
}

fn location(storage: &str, merchant: &str) -> Value {
    json!({
        "storageLocationId": storage,
        "merchantLocationKey": merchant,
        "materialFingerprint": print(),
    })
}

fn selected() -> Value {
    json!({
        "connectionId": "chn_1",
        "setupGeneration": 2,
        "policies": [policy("return"), policy("payment"), policy("fulfillment")],
        "locationPairs": [location("loc_1", "key_1"), location("loc_1", "key_2")],
    })
}

fn activation() -> Value {
    json!({
        "connectionId": "chn_1",
        "credentialReference": "ref_1",
        "bindings": [{"storageLocationId": "loc_1", "revision": 3}],
    })
}

/// The value with the member at `pointer`'s parent set, or removed for `None`.
fn with(mut payload: Value, parent: &str, name: &str, value: Option<Value>) -> Value {
    let data = payload
        .pointer_mut(parent)
        .and_then(Value::as_object_mut)
        .unwrap();
    match value {
        Some(value) => data.insert(name.into(), value),
        None => data.remove(name),
    };
    payload
}

#[track_caller]
fn refused(kind: &str, stream: &str, payload: Value) {
    assert_eq!(
        plan(&fact(kind, stream, payload.clone())),
        Err(Stop::Poison),
        "{kind} {payload}"
    );
}

/// The replay is the incumbent subscription as Channels' worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    assert!(REPLAY.valid());
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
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
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    // An undeclared revision is 1.
    assert_eq!(groups[0].get("projectionRevision"), None);
    assert_eq!(REPLAY.revision, 1);
}

/// The incumbent's rules, by the text that states them: a change to one of
/// them fails until the port is revisited.
#[test]
fn the_rules_are_the_incumbents() {
    let text = |source: &str| source.replace("\r\n", "\n");
    let policy = text(include_str!("../../../domain/setup-reconciliation.ts"));
    assert!(policy.contains(&format!("  cadenceSeconds: {CADENCE_SECONDS},\n")));
    assert!(policy.contains(&format!(
        "ebaySellerSetupFallbackRevision = \"{FALLBACK_REVISION}\""
    )));
    let selection = text(include_str!("../../../domain/setup-selection.ts"));
    for rule in [
        "value.length > 256 || /[\\u0000-\\u001f]/u.test(value)",
        "/^v1:[a-f0-9]{64}$/",
        "value.policies.length !== 3",
        "value.locationPairs.length < 1",
        "value.locationPairs.length > 200",
        "closed(value, [\"connectionId\", \"setupGeneration\", \"policies\", \"locationPairs\"]);",
        "closed(item, [\"policyType\", \"policyId\", \"materialFingerprint\"]);",
        "closed(item, [\"storageLocationId\", \"merchantLocationKey\", \"materialFingerprint\"]);",
    ] {
        assert_eq!(selection.matches(rule).count(), 1, "{rule}");
    }
    assert!(
        text(include_str!("../../../domain/setup-material.ts"))
            .contains(r#"policyTypes = ["fulfillment", "payment", "return"] as const"#)
    );
    let projection = text(include_str!("../../setup-reconciliation-projection.ts"));
    for rule in [
        "envelope.streamId !== `channels.ebay-seller-setup-${data.connectionId}` ||\n        envelope.streamVersion !== data.setupGeneration",
        "if (latest === data.setupGeneration) return;",
        "const superseded = latest > data.setupGeneration;",
        "            envelope.timing.occurredAt,\n            ebaySellerSetupFallbackRevision,\n            cadence,\n            superseded,",
        "ebaySellerSetupReconciliationPolicy.defaultValue.cadenceSeconds",
    ] {
        assert_eq!(projection.matches(rule).count(), 1, "{rule}");
    }
    assert_eq!(
        projection
            .matches(
                "if (envelope.streamId !== `channels.connection-${data.connectionId}`) return;"
            )
            .count(),
        2
    );
}

#[test]
fn each_fact_names_its_connection() {
    let id = || "chn_1".to_owned();
    let planned = |kind, stream, payload| plan(&fact(kind, stream, payload)).unwrap();
    assert_eq!(
        planned(SELECTED, SETUP, selected()),
        Some(Work::Selected {
            connection: id(),
            generation: 2
        })
    );
    assert_eq!(
        planned(ACTIVATED, CONNECTION, activation()),
        Some(Work::Activated { connection: id() })
    );
    let ended = json!({"connectionId": "chn_1"});
    assert_eq!(
        planned(DISCONNECTED, CONNECTION, ended.clone()),
        Some(Work::Disconnected { connection: id() })
    );
    // Another connection's stream, another generation and another type.
    for other in [
        planned(SELECTED, "channels.ebay-seller-setup-chn_2", selected()),
        planned(
            SELECTED,
            SETUP,
            with(selected(), "", "setupGeneration", Some(json!(3))),
        ),
        planned(ACTIVATED, "channels.connection-chn_2", activation()),
        planned(DISCONNECTED, "channels.connection-chn_2", ended),
        planned(CONNECTED, CONNECTION, json!(7)),
    ] {
        assert_eq!(other, None);
    }
}

#[test]
fn a_selection_at_the_codecs_edges_is_read() {
    let mut data = selected();
    data["setupGeneration"] = json!(2.0);
    data["policies"][0]["policyId"] = json!("\u{1f600}".repeat(128));
    data["locationPairs"] = (0..200)
        .map(|n| location("loc_\u{7f}", &format!("key_{n}")))
        .collect();
    assert!(plan(&fact(SELECTED, SETUP, data)).unwrap().is_some());
}

#[test]
fn a_selection_the_codec_refuses_quarantines() {
    let set = |parent: &str, name: &str, value| with(selected(), parent, name, Some(value));
    for payload in [
        set("", "extra", json!(1)),
        with(selected(), "", "policies", None),
        set("", "connectionId", json!("")),
        set("", "connectionId", json!("a\u{1f}")),
        set("", "connectionId", json!(7)),
        set("", "setupGeneration", json!(0)),
        set("", "setupGeneration", json!(1.5)),
        set("", "setupGeneration", json!("2")),
        set("", "setupGeneration", json!(9_007_199_254_740_992_u64)),
        set("", "policies", json!({})),
        set("", "policies", json!([policy("return"), policy("payment")])),
        set("/policies/0", "policyType", json!("payment")),
        set("/policies/0", "policyType", json!("shipping")),
        set("/policies/0", "policyId", json!("p".repeat(257))),
        set("/policies/0", "extra", json!(null)),
        set("/policies/0", "materialFingerprint", json!("v1:0a")),
        set("", "locationPairs", json!([])),
        set("", "locationPairs", json!([7])),
        set(
            "",
            "locationPairs",
            (0..201)
                .map(|n| location("loc_1", &format!("key_{n}")))
                .collect(),
        ),
        set("/locationPairs/0", "merchantLocationKey", json!(null)),
        set("/locationPairs/0", "merchantLocationKey", json!("key_2")),
        set("/locationPairs/0", "storageLocationId", json!("")),
        set(
            "/locationPairs/0",
            "materialFingerprint",
            json!(print().to_uppercase()),
        ),
        set(
            "/locationPairs/0",
            "materialFingerprint",
            json!(format!("{}\n", print())),
        ),
    ] {
        refused(SELECTED, SETUP, payload);
    }
}

#[test]
fn a_connection_fact_passes_the_connection_codec() {
    refused(
        ACTIVATED,
        CONNECTION,
        with(activation(), "", "bindings", Some(json!([]))),
    );
    refused(
        DISCONNECTED,
        CONNECTION,
        json!({"connectionId": "chn_1", "reason": "seller"}),
    );
    // A row the incumbent's page read refuses stalls the group instead.
    for payload in [json!(null), json!([]), json!("text")] {
        for kind in EVENT_TYPES {
            assert_eq!(
                plan(&fact(kind, CONNECTION, payload.clone())),
                Err(Stop::Data)
            );
        }
    }
}
