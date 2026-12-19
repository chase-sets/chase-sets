use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.restock-decision-rsd_1".into(),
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

fn pending() -> Value {
    json!({
        "decisionId": "rsd_1",
        "accountId": "acc_1",
        "orderId": "ord_1",
        "itemId": "itm_1",
        "quantity": 2,
        "source": "shipment-return",
        "sourceRef": {"n": 1.0, "shipmentId": "shp_1"},
        "shipmentId": "shp_1",
        "returnReason": "damaged",
        "pendingAt": "2026-11-30T12:00:00.000Z",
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
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(2));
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
    assert!(index.contains(
        "\"inventory-restock-decision-projection\": resetInventoryRestockDecisionProjection,"
    ));
    assert!(index.contains(&format!("await db.query(`{RESET_LOCK}`);")));
}

/// The statements are the incumbent's text, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    for sql in [RESET_MISSING, MARK_PENDING, RECORD] {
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
fn a_pending_decision_binds_its_reference_and_times() {
    let planned = plan(PENDING, pending()).unwrap().unwrap();
    assert_eq!(planned.sql, MARK_PENDING);
    assert_eq!(planned.retry, Some(MISSING_ITEM));
    assert_eq!(
        planned.values,
        some(&[
            Some("rsd_1"),
            Some("acc_1"),
            Some("ord_1"),
            Some("itm_1"),
            Some("2"),
            Some("shipment-return"),
            Some(r#"{"n":1,"shipmentId":"shp_1"}"#),
            Some("shp_1"),
            Some("damaged"),
            Some("2026-11-30T12:00:00.000Z"),
            Some(AT),
            Some("3"),
        ])
    );
}

/// `JSON.stringify(data.sourceRef)`: undefined binds NULL, every present
/// value (null and falsy values included) is its JSON text.
#[test]
fn the_reference_is_json_unless_absent() {
    for (reference, stored) in [
        (Some(json!(null)), Some("null")),
        (Some(json!("")), Some(r#""""#)),
        (Some(json!(0)), Some("0")),
        (Some(json!(false)), Some("false")),
        (Some(json!([1, "a"])), Some(r#"[1,"a"]"#)),
        (Some(json!(1e21)), Some("1e+21")),
        (None, None),
    ] {
        let mut data = pending();
        match &reference {
            Some(r) => data["sourceRef"] = r.clone(),
            None => {
                data.as_object_mut().unwrap().remove("sourceRef");
            }
        }
        assert_eq!(values(PENDING, data)[6].as_deref(), stored, "{reference:?}");
    }
}

#[test]
fn absent_members_bind_null_and_scalars_bind_through_string() {
    let mut data = pending();
    for absent in ["shipmentId", "returnReason"] {
        data.as_object_mut().unwrap().remove(absent);
    }
    data["accountId"] = json!(7);
    data["quantity"] = json!("3");
    data["source"] = json!(true);
    let v = values(PENDING, data);
    assert_eq!(v[1].as_deref(), Some("7"));
    assert_eq!(v[4].as_deref(), Some("3"));
    assert_eq!(v[5].as_deref(), Some("true"));
    assert_eq!(v[7..9], some(&[None, None]));
}

#[test]
fn a_recorded_decision_binds_its_outcome_and_the_stream_version() {
    let planned = plan(
        RECORDED,
        json!({"decisionId": "rsd_1", "outcome": "restock", "damageNote": null, "decidedAt": "t1"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, RECORD);
    assert_eq!(planned.retry, None);
    assert_eq!(
        planned.values,
        some(&[
            Some("rsd_1"),
            Some("restock"),
            None,
            Some("t1"),
            Some(AT),
            Some("3")
        ])
    );
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    let mut data = pending();
    data["decisionId"] = json!(["rsd_1"]);
    assert_eq!(plan(PENDING, data), Err(Refusal::ArrayBind("decisionId")));
    let mut data = pending();
    data["returnReason"] = json!({"why": "damaged"});
    assert_eq!(
        plan(PENDING, data),
        Err(Refusal::ObjectBind("returnReason"))
    );
    assert_eq!(
        plan(
            RECORDED,
            json!({"decisionId": "rsd_1", "outcome": {"kind": "restock"}})
        ),
        Err(Refusal::ObjectBind("outcome"))
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(kind, json!([])), Err(Refusal::Data));
    }
    assert_eq!(
        plan("inventory.restock-decision.voided", json!([])),
        Ok(None)
    );
}
