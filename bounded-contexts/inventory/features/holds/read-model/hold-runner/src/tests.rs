use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.hold-hld_1".into(),
        version: 3,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn plan(kind: &str, payload: Value) -> Result<Option<Statement>, Refusal> {
    statement(&fact(kind, payload))
}

fn values(kind: &str, payload: Value) -> Vec<Option<String>> {
    plan(kind, payload).unwrap().unwrap().values
}

fn some(values: &[Option<&str>]) -> Vec<Option<String>> {
    values.iter().map(|v| v.map(str::to_owned)).collect()
}

fn placed() -> Value {
    json!({
        "holdId": "hld_1",
        "accountId": "acc_1",
        "itemId": "itm_1",
        "quantity": 2,
        "reason": "Show case",
        "notes": "front",
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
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
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(6));
}

/// The incumbent group declares a truncating reset over its own table;
/// Inventory's linked reset replaces the truncate, as this runner's does.
#[test]
fn the_group_declares_its_reset_and_table() {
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
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(RESET_DELETE, format!("DELETE FROM {}", OWNED_TABLES[0]));
    let index = include_str!("../../../../../index.ts");
    assert!(index.contains("\"inventory-hold-projection\": resetInventoryHoldProjection,"));
    assert!(index.contains(&format!("await db.query(`{RESET_LOCK}`);")));
}

/// The statements are the incumbent's text, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    for sql in [
        RESET_MISSING,
        PLACE,
        RELEASE,
        CONSUME,
        CONVERT,
        EXPIRE,
        EXTEND,
    ] {
        assert!(source.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(source.contains(&format!("\"{RESET_DELETE}\"")));
    // The one rejection the incumbent makes transient.
    assert!(source.contains(&format!("error.code === \"{}\"", MISSING_ITEM.0)));
    assert!(source.contains(&format!("error.constraint === \"{}\"", MISSING_ITEM.1)));
    let schema = include_str!("../../schema.ts");
    assert!(schema.contains("  item_id text NOT NULL REFERENCES inventory_items(item_id),"));
}

#[test]
fn a_placement_with_a_purpose_binds_its_reference_and_expiry() {
    let mut data = placed();
    data["purpose"] = json!("checkout");
    data["sourceRef"] = json!({"id": "crt_1", "kind": "cart", "n": 1.0});
    data["expiresAt"] = json!("2026-12-02T00:00:00.000Z");
    let planned = plan(PLACED, data).unwrap().unwrap();
    assert_eq!(planned.sql, PLACE);
    assert_eq!(planned.retry, Some(MISSING_ITEM));
    assert_eq!(
        planned.values,
        some(&[
            Some("hld_1"),
            Some("acc_1"),
            Some("itm_1"),
            Some("2"),
            Some("Show case"),
            Some("front"),
            Some("checkout"),
            Some(r#"{"id":"crt_1","kind":"cart","n":1}"#),
            Some("2026-12-02T00:00:00.000Z"),
            Some(AT),
            Some("3"),
        ])
    );
}

#[test]
fn a_placement_without_a_purpose_is_an_order_or_manual_hold() {
    let mut order = placed();
    order["reason"] = json!("Ordering commitment");
    order["sourceRef"] = json!({"ignored": true});
    order["purpose"] = json!("");
    let v = values(PLACED, order);
    assert_eq!(v[5..9], some(&[Some("front"), Some("order"), None, None]));
    // `data.notes ?? data.reason`, and a falsy purpose falls through.
    let mut manual = placed();
    manual.as_object_mut().unwrap().remove("notes");
    manual["purpose"] = json!(0);
    manual["expiresAt"] = json!("2026-12-02T00:00:00.000Z");
    let v = values(PLACED, manual);
    assert_eq!(
        v[5..9],
        some(&[Some("Show case"), Some("manual"), None, None])
    );
    let mut manual = placed();
    manual["notes"] = json!(null);
    manual["reason"] = json!(7);
    assert_eq!(values(PLACED, manual)[5].as_deref(), Some("7"));
}

#[test]
fn a_truthy_reference_is_json_and_a_falsy_one_is_null() {
    for (reference, stored) in [
        (json!("crt_1"), Some(r#""crt_1""#)),
        (json!(5), Some("5")),
        (json!([1, "a"]), Some(r#"[1,"a"]"#)),
        (json!(""), None),
        (json!(0), None),
        (json!(false), None),
        (json!(null), None),
    ] {
        let mut data = placed();
        data["purpose"] = json!("checkout");
        data["sourceRef"] = reference.clone();
        assert_eq!(values(PLACED, data)[7].as_deref(), stored, "{reference}");
        let converted = values(
            CONVERTED,
            json!({"holdId": "hld_1", "purpose": "order", "sourceRef": reference}),
        );
        assert_eq!(converted[2].as_deref(), stored);
    }
}

#[test]
fn each_transition_binds_its_time_and_the_stream_version() {
    let cases = [
        (
            RELEASED,
            RELEASE,
            json!({"holdId": "hld_1", "releasedAt": "t1", "releaseReason": "cancelled"}),
            some(&[
                Some("hld_1"),
                Some(AT),
                Some("t1"),
                Some("cancelled"),
                Some("3"),
            ]),
        ),
        (
            RELEASED,
            RELEASE,
            json!({"holdId": "hld_1", "releasedAt": "t1"}),
            some(&[Some("hld_1"), Some(AT), Some("t1"), None, Some("3")]),
        ),
        (
            CONSUMED,
            CONSUME,
            json!({"holdId": "hld_1", "consumedAt": "t2"}),
            some(&[Some("hld_1"), Some(AT), Some("t2"), Some("3")]),
        ),
        (
            CONVERTED,
            CONVERT,
            json!({"holdId": "hld_1", "purpose": "order", "expiresAt": null}),
            some(&[
                Some("hld_1"),
                Some("order"),
                None,
                None,
                Some(AT),
                Some("3"),
            ]),
        ),
        (
            EXPIRED,
            EXPIRE,
            json!({"holdId": "hld_1", "expiredAt": "t3"}),
            some(&[Some("hld_1"), Some(AT), Some("t3"), Some("3")]),
        ),
        (
            EXTENDED,
            EXTEND,
            json!({"holdId": "hld_1", "expiresAt": "t4", "extensionCount": 2}),
            some(&[Some("hld_1"), Some("t4"), Some("2"), Some(AT), Some("3")]),
        ),
    ];
    for (kind, sql, data, expected) in cases {
        let planned = plan(kind, data).unwrap().unwrap();
        assert_eq!(planned.sql, sql);
        assert_eq!(planned.values, expected, "{kind}");
        assert_eq!(planned.retry, None);
    }
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    let mut data = placed();
    data["holdId"] = json!(["hld_1"]);
    assert_eq!(plan(PLACED, data), Err(Refusal::ArrayBind("holdId")));
    let mut data = placed();
    data["purpose"] = json!({"kind": "order"});
    assert_eq!(plan(PLACED, data), Err(Refusal::ObjectBind("purpose")));
    assert_eq!(
        plan(
            RELEASED,
            json!({"holdId": "hld_1", "releasedAt": {"at": 1}})
        ),
        Err(Refusal::ObjectBind("releasedAt"))
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(kind, json!([])), Err(Refusal::Data));
    }
    assert_eq!(plan("inventory.hold.requested", json!([])), Ok(None));
}
