use super::*;
use serde_json::json;

fn collision(extra: Value) -> Value {
    let mut data = json!({
        "collisionId": "col_1",
        "accountId": "acc_1",
        "itemId": "itm_1",
        "storageLocationId": "loc_1",
        "mode": "protect-orders",
        "reason": "offline sale",
        "requestedQuantity": 3,
        "appliedQuantity": 1,
        "refusedQuantity": 2,
        "heldQuantity": 2,
        "availableQuantity": 0,
        "releasedHoldQuantity": 0,
        "affectedOrders": [{"orderId": "ord_1", "quantity": 2.0}],
        "recordedAt": "2026-12-01T00:00:00.000Z",
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        "inventory-hold-collision-projection:inventory:v1"
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:inventory.{PROJECTION}")
    );
    assert_eq!(REPLAY.subscription, format!("inventory.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Inventory's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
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
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(1));
}

/// The incumbent group resets by truncating its own table, as this
/// runner's recovery does.
#[test]
fn the_group_declares_a_truncating_reset() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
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
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
}

#[test]
fn a_recorded_collision_binds_every_member_and_the_stream_version() {
    let planned = plan(EVENT_TYPE, &collision(json!({})), 4).unwrap().unwrap();
    assert_eq!(planned.sql, UPSERT);
    let expected: Vec<Option<String>> = [
        "col_1",
        "acc_1",
        "itm_1",
        "loc_1",
        "protect-orders",
        "offline sale",
        "3",
        "1",
        "2",
        "2",
        "0",
        "0",
        r#"[{"orderId":"ord_1","quantity":2}]"#,
        "2026-12-01T00:00:00.000Z",
        "4",
    ]
    .into_iter()
    .map(|v| Some(v.to_owned()))
    .collect();
    assert_eq!(planned.values, expected);
}

/// `affectedOrders` goes through `JSON.stringify` before node-postgres sees
/// it; other members take `prepareValue`.
#[test]
fn members_bind_as_the_incumbent_prepares_them() {
    let values = |extra: Value| {
        plan(EVENT_TYPE, &collision(extra), 1)
            .unwrap()
            .unwrap()
            .values
    };
    let mut absent = collision(json!({}));
    absent.as_object_mut().unwrap().remove("affectedOrders");
    absent.as_object_mut().unwrap().remove("reason");
    let v = plan(EVENT_TYPE, &absent, 1).unwrap().unwrap().values;
    assert_eq!(v[5], None);
    assert_eq!(v[12], None);
    assert_eq!(
        values(json!({"affectedOrders": null}))[12].as_deref(),
        Some("null")
    );
    assert_eq!(
        values(json!({"affectedOrders": {"a": 1e21}}))[12].as_deref(),
        Some(r#"{"a":1e+21}"#)
    );
    assert_eq!(
        values(json!({"requestedQuantity": 1.5}))[6].as_deref(),
        Some("1.5")
    );
    assert_eq!(
        values(json!({"heldQuantity": true}))[9].as_deref(),
        Some("true")
    );
    assert_eq!(
        values(json!({"reason": {"code": "x"}}))[5].as_deref(),
        Some(r#"{"code":"x"}"#)
    );
    assert_eq!(
        plan(EVENT_TYPE, &collision(json!({"itemId": ["itm_1"]})), 1),
        Err(Refusal::ArrayBind("itemId"))
    );
    // An object whose text depends on member order stalls; affectedOrders
    // binds to jsonb, which keeps no order, so it still writes.
    for reason in [
        json!({"code": "x", "at": 1}),
        json!({"code": {"a": 1, "b": 2}}),
        json!({"code": [{"a": 1, "b": 2}]}),
    ] {
        assert_eq!(
            plan(EVENT_TYPE, &collision(json!({"reason": reason})), 1),
            Err(Refusal::ObjectBind("reason"))
        );
    }
    assert_eq!(
        values(json!({"affectedOrders": {"a": 1, "b": 2}}))[12].as_deref(),
        Some(r#"{"a":1,"b":2}"#)
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(EVENT_TYPE, &json!("text"), 1), Err(Refusal::Data));
    assert_eq!(plan(EVENT_TYPE, &json!([]), 1), Err(Refusal::Data));
    assert_eq!(plan("inventory.hold.placed", &json!("text"), 1), Ok(None));
}

#[test]
fn a_stored_fact_plans_with_its_stream_version() {
    let row = Fact {
        id: "evt_1".into(),
        stream: "inventory.hold-collision-col_1".into(),
        version: 7,
        position: 9,
        kind: EVENT_TYPE.into(),
        payload: collision(json!({})),
        recorded_at: "2026-12-02T00:00:00.000Z".into(),
        occurred_at: "2026-12-02T00:00:00.000Z".into(),
        trace_id: None,
    };
    let values = statement(&row).unwrap().unwrap().values;
    assert_eq!(values[13].as_deref(), Some("2026-12-01T00:00:00.000Z"));
    assert_eq!(values[14].as_deref(), Some("7"));
}
