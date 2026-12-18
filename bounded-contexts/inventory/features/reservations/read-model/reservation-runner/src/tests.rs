use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn values(kind: &str, data: Value) -> Vec<Option<String>> {
    plan(kind, &data, AT).unwrap().unwrap().values
}

fn confirmed() -> Value {
    json!({
        "reservationRequestId": "rsv_1",
        "orderId": "ord_1",
        "sellerAccountId": "acc_1",
        "inventoryItemId": "itm_1",
        "quantity": 2,
        "holdId": "hld_1",
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        "inventory-reservation-projection:inventory:v1"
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
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(3));
}

/// The incumbent group truncates its one owned table, with no linked reset.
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
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let index = include_str!("../../../../../index.ts");
    let linked = index
        .split("const linkedReadModelResets")
        .nth(1)
        .and_then(|rest| rest.split("};").next())
        .unwrap();
    assert!(linked.contains("inventory-storage-location-projection"));
    assert!(!linked.contains(PROJECTION));
}

#[test]
fn a_confirmation_binds_the_hold_and_the_recorded_time() {
    let planned = plan(CONFIRMED, &confirmed(), AT).unwrap().unwrap();
    assert_eq!(planned.sql, CONFIRM);
    assert_eq!(
        planned.values,
        vec![
            Some("rsv_1".into()),
            Some("ord_1".into()),
            Some("acc_1".into()),
            Some("itm_1".into()),
            Some("2".into()),
            Some("hld_1".into()),
            Some(AT.into()),
        ]
    );
}

#[test]
fn a_rejection_binds_the_reason_in_the_hold_place() {
    let mut data = confirmed();
    data["reason"] = json!("insufficient stock");
    let planned = plan(REJECTED, &data, AT).unwrap().unwrap();
    assert_eq!(planned.sql, REJECT);
    assert_eq!(planned.values[5].as_deref(), Some("insufficient stock"));
    assert_eq!(planned.values.len(), 7);
    assert_eq!(values(REJECTED, json!({}))[5], None);
}

#[test]
fn a_release_binds_the_payload_time_not_the_recorded_time() {
    let planned = plan(
        RELEASED,
        &json!({"reservationRequestId": "rsv_1", "releasedAt": "2026-12-03T00:00:00.000Z", "quantity": 9}),
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, RELEASE);
    assert_eq!(
        planned.values,
        vec![
            Some("rsv_1".into()),
            Some("2026-12-03T00:00:00.000Z".into())
        ]
    );
    assert_eq!(values(RELEASED, json!({})), vec![None, None]);
}

/// Members take node-postgres's `prepareValue`: numbers and booleans through
/// `String`; arrays and objects refused.
#[test]
fn members_bind_as_node_postgres_prepares_them() {
    let v = values(
        CONFIRMED,
        json!({"reservationRequestId": 7.0, "orderId": true, "quantity": 1e21, "holdId": 0.1, "inventoryItemId": null}),
    );
    assert_eq!(v[0].as_deref(), Some("7"));
    assert_eq!(v[1].as_deref(), Some("true"));
    assert_eq!(v[2], None);
    assert_eq!(v[3], None);
    assert_eq!(v[4].as_deref(), Some("1e+21"));
    assert_eq!(v[5].as_deref(), Some("0.1"));
    assert_eq!(
        plan(CONFIRMED, &json!({"orderId": ["a"]}), AT),
        Err(Refusal::ArrayBind("orderId"))
    );
    assert_eq!(
        plan(REJECTED, &json!({"reason": {"en": "x"}}), AT),
        Err(Refusal::ObjectBind("reason"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(RELEASED, &json!("text"), AT), Err(Refusal::Data));
    assert_eq!(plan(CONFIRMED, &json!([]), AT), Err(Refusal::Data));
    assert_eq!(plan("inventory.hold.placed", &json!("text"), AT), Ok(None));
}

#[test]
fn a_stored_fact_plans_with_its_recorded_time() {
    let row = Fact {
        id: "evt_1".into(),
        stream: "inventory.reservation-rsv_1".into(),
        version: 1,
        position: 9,
        kind: CONFIRMED.into(),
        payload: confirmed(),
        recorded_at: "2026-12-02T03:04:05.678Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    assert_eq!(
        statement(&row).unwrap().unwrap().values[6].as_deref(),
        Some("2026-12-02T03:04:05.678Z")
    );
}
