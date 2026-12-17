use super::*;
use chase_sets_projection_runner::Fact;
use serde_json::json;

fn find<'a>(v: &'a serde_json::Value, key: &str, name: &str) -> Option<&'a serde_json::Value> {
    if v.get(key).and_then(|s| s.as_str()) == Some(name) {
        return Some(v);
    }
    v.as_array()
        .and_then(|a| a.iter().find_map(|v| find(v, key, name)))
        .or_else(|| {
            v.as_object()
                .and_then(|o| o.values().find_map(|v| find(v, key, name)))
        })
}

#[test]
fn binds_the_registered_manifest_contract_and_checkpoint() {
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let contract: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    // The generated contract's runner entry is the subscription the worker builds.
    let runner = find(&contract["runners"], "subscriptionName", SUBSCRIPTION).unwrap();
    assert!(REPLAY.valid());
    {
        let v = runner;
        assert_eq!(v["subscriptionVersion"], REPLAY.version);
        assert_eq!(v["sourceContextName"], REPLAY.source);
        assert_eq!(v["projectionName"], REPLAY.projection);
        let mut actual: Vec<_> = v["eventTypes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        let mut expected = EVENT_TYPES;
        actual.sort();
        expected.sort();
        assert_eq!(actual, expected);
    }
    assert_eq!(runner["checkpointKey"], KEY);
    assert_eq!(runner["targetContextName"], REPLAY.target);
    assert_eq!(runner["errorPolicy"], "strict-per-stream");
    assert_eq!(runner["checkpointBatchSize"], 100);
    assert_eq!(runner["inlineApply"], false);
    // The incumbent reads every stream of these types, with no prefix filter.
    assert_eq!(runner["streamPrefixes"], "<undefined>");
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    assert_eq!(REPLAY.pass_timeout, Duration::from_secs(40));
    let group = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["projectionName"] == REPLAY.projection)
        .unwrap();
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(
        group
            .get("projectionRevision")
            .and_then(|r| r.as_u64())
            .unwrap_or(1),
        u64::from(REPLAY.revision)
    );
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
}

fn fact(kind: &str, stream: &str, payload: serde_json::Value) -> Fact {
    Fact {
        id: "fact".into(),
        stream: stream.into(),
        version: 1,
        position: 9_007_199_254_740_993,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.001Z".into(),
        trace_id: None,
    }
}

#[test]
fn plans_the_incumbent_upsert_with_its_null_and_option_rules() {
    let f = fact(
        CREATED,
        "discovery.product-alert-a",
        json!({
            "alertId": "a", "accountId": "acc", "marketSide": "offer", "catalogItemId": "cat",
            "productId": "p", "selectedOptions": [{"k": 0.1}], "thresholdAmount": "12.50"
        }),
    );
    let planned = plan(&f).unwrap().unwrap();
    assert_eq!(planned.sql, plan::UPSERT_PAGE);
    assert_eq!(
        planned.values,
        vec![
            Bind::Text("a"),
            Bind::Text("acc"),
            Bind::Text("offer"),
            Bind::Text("cat"),
            Bind::Text("p"),
            Bind::Json(r#"[{"k":0.1}]"#.into()),
            Bind::Null,
            Bind::Text("12.50"),
            Bind::Null,
            Bind::Text("active"),
            Bind::Text("2026-01-01T00:00:00.001Z"),
            Bind::Text("2026-01-01T00:00:00.001Z"),
        ]
    );
    // Anything but an array becomes [].
    for options in [json!({"a": 1}), json!("x"), json!(null)] {
        let f = fact(
            CREATED,
            "discovery.product-alert-a",
            json!({"alertId": "a", "selectedOptions": options}),
        );
        assert_eq!(
            plan(&f).unwrap().unwrap().values[5],
            Bind::Json("[]".into())
        );
    }
}

#[test]
fn plans_each_transition_from_the_stream_id() {
    for (kind, status) in [
        (PAUSED, "paused"),
        (RESUMED, "active"),
        (DELETED, "deleted"),
    ] {
        let f = fact(kind, "discovery.product-alert-pa_1", json!({}));
        let planned = plan(&f).unwrap().unwrap();
        assert_eq!(planned.sql, plan::TRANSITION_PAGE);
        assert_eq!(
            planned.values,
            vec![
                Bind::Text(status),
                Bind::Text("2026-01-01T00:00:00.001Z"),
                Bind::Text("pa_1")
            ]
        );
    }
    assert_eq!(plan(&fact("other.type", "x", json!(1))), Ok(None));
}

#[test]
fn refuses_what_it_does_not_plan() {
    assert_eq!(
        plan(&fact(PAUSED, "discovery.product-alerts-x", json!({}))),
        Err(Refusal::WrongStream)
    );
    assert_eq!(
        plan(&fact(CREATED, "discovery.product-alert-a", json!([]))),
        Err(Refusal::Payload)
    );
    assert_eq!(
        plan(&fact(
            CREATED,
            "discovery.product-alert-a",
            json!({"thresholdAmount": 12.5})
        )),
        Err(Refusal::Field("thresholdAmount"))
    );
}
