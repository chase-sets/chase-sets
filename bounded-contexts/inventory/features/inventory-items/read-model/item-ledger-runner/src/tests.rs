use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const OCCURRED: &str = "2026-11-30T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.hold-hld_1".into(),
        version: 3,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: OCCURRED.into(),
        trace_id: None,
    }
}

fn text(s: &str) -> Bind {
    Bind::Text(Some(s.into()))
}

fn null() -> Bind {
    Bind::Text(None)
}

fn insert(kind: &str, payload: Value, hold: Option<&Hold>) -> Vec<Bind> {
    match plan(&fact(kind, payload), hold).unwrap() {
        Plan::Insert(values) => values,
        other => panic!("{other:?}"),
    }
}

/// The binds after the entry id, item and account, up to the event type.
fn tail(values: &[Bind]) -> &[Bind] {
    &values[4..15]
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
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(9));
}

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
    // Inventory's linked resets cover other groups only.
    let index = include_str!("../../../../../index.ts");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
}

/// The statements are the incumbent's text, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../ledger-projection.ts");
    for sql in [INSERT, LEDGER_HOLD, HOLD] {
        assert!(source.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(source.contains("`${input.event.streamId}:${input.event.streamVersion}`,"));
    assert!(source.contains("return userId.includes(\"_system\") ? \"system\" : \"seller\";"));
    assert!(source.contains(
        r#"return ["order", "manual", "checkout", "pos", "channel", "transfer"].includes(String(value));"#
    ));
}

#[test]
fn a_creation_binds_the_quantity_and_the_audit_actor() {
    let values = insert(
        ITEM_CREATED,
        json!({"itemId": "itm_1", "accountId": "acc_1", "totalQuantity": 4}),
        None,
    );
    assert_eq!(values.len(), 19);
    assert_eq!(values[0], text("inventory.hold-hld_1:3"));
    assert_eq!(values[1], text("itm_1"));
    assert_eq!(values[2], text("acc_1"));
    assert_eq!(values[3], text(OCCURRED));
    assert_eq!(values[4], text("created"));
    assert_eq!(values[5], text("4"));
    assert_eq!(values[8], text("Inventory item created"));
    assert_eq!(values[14], Bind::Actor);
    assert_eq!(values[15], text(ITEM_CREATED));
    assert_eq!(values[16], text("inventory.hold-hld_1"));
    assert_eq!(values[17], text("3"));
    assert_eq!(values[18], text(AT));
}

#[test]
fn an_adjustment_binds_the_audit_account_and_a_truthy_source() {
    let values = insert(
        ITEM_ADJUSTED,
        json!({"itemId": "itm_1", "quantityDelta": -2, "reason": "count", "reasonCode": null,
               "note": 7, "sourceRef": {"orderId": "ord_1", "reservationRequestId": "rr_1"}}),
        None,
    );
    assert_eq!(values[2], Bind::Account);
    assert_eq!(
        tail(&values),
        [
            text("adjusted"),
            text("-2"),
            null(),
            null(),
            text("count"),
            null(),
            text("7"),
            null(),
            null(),
            text(r#"{"orderId":"ord_1","reservationRequestId":"rr_1"}"#),
            Bind::Actor,
        ]
    );
    for falsy in [json!(false), json!(0), json!(""), json!(null)] {
        let values = insert(
            ITEM_ADJUSTED,
            json!({"itemId": "i", "sourceRef": falsy}),
            None,
        );
        assert_eq!(values[13], null());
    }
    let values = insert(
        ITEM_ADJUSTED,
        json!({"itemId": "i", "sourceRef": "s"}),
        None,
    );
    assert_eq!(values[13], text("\"s\""));
}

#[test]
fn an_offline_sale_binds_its_price_and_channel() {
    let values = insert(
        OFFLINE_SALE,
        json!({"itemId": "itm_1", "salePriceAmount": "4.50", "channel": "show"}),
        None,
    );
    assert_eq!(values[2], Bind::Account);
    assert_eq!(values[8], text("Offline sale"));
    assert_eq!(values[11], text("4.50"));
    assert_eq!(values[12], text("show"));
    assert_eq!(values[14], Bind::Actor);
}

#[test]
fn a_placement_defaults_to_a_manual_purpose_and_the_audit_actor() {
    let base = json!({"itemId": "itm_1", "accountId": "acc_1", "quantity": 2, "reason": "r"});
    let values = insert(HOLD_PLACED, base.clone(), None);
    assert_eq!(values[6], text("2"));
    assert_eq!(values[7], text("manual"));
    assert_eq!(values[14], Bind::Actor);
    let mut explicit = base.clone();
    explicit["purpose"] = json!(null);
    assert_eq!(insert(HOLD_PLACED, explicit, None)[7], text("manual"));
    let mut order = base.clone();
    order["purpose"] = json!("order");
    let values = insert(HOLD_PLACED, order, None);
    assert_eq!(values[7], text("order"));
    assert_eq!(values[14], text("system"));
    let mut numeric = base;
    numeric["purpose"] = json!(5);
    let values = insert(HOLD_PLACED, numeric, None);
    assert_eq!(values[7], text("5"));
    assert_eq!(values[14], text("system"));
}

#[test]
fn a_restock_decision_falls_back_to_its_outcome() {
    let values = insert(
        RESTOCK_DECISION,
        json!({"itemId": "i", "accountId": "a", "quantity": 1, "reason": "", "outcome": "restock"}),
        None,
    );
    assert_eq!(values[7], text("order"));
    assert_eq!(values[8], text("restock"));
    assert_eq!(values[14], text("seller"));
    let values = insert(
        RESTOCK_DECISION,
        json!({"itemId": "i", "accountId": "a", "quantity": 1, "reason": "keep", "outcome": "x"}),
        None,
    );
    assert_eq!(values[8], text("keep"));
}

#[test]
fn a_lifecycle_fact_asks_for_its_hold_or_skips() {
    let row = fact(HOLD_RELEASED, json!({"holdId": "hld_1"}));
    assert_eq!(plan(&row, None), Ok(Plan::Lookup("hld_1".into())));
    for id in [json!(""), json!(7), json!(null)] {
        let row = fact(HOLD_EXPIRED, json!({ "holdId": id }));
        assert_eq!(plan(&row, None), Ok(Plan::Skip));
    }
    assert_eq!(plan(&fact(HOLD_CONSUMED, json!({})), None), Ok(Plan::Skip));
}

#[test]
fn a_lifecycle_fact_binds_its_hold() {
    let hold = Hold {
        account_id: Some("acc_1".into()),
        item_id: Some("itm_1".into()),
        quantity: Some("2".into()),
        purpose: Some("manual".into()),
        source_ref: json!({"orderId": "o", "reservationRequestId": "r"}),
    };
    let released = insert(
        HOLD_RELEASED,
        json!({"holdId": "hld_1", "reason": "  ", "releaseReason": "gone"}),
        Some(&hold),
    );
    assert_eq!(released[1], text("itm_1"));
    assert_eq!(released[2], text("acc_1"));
    assert_eq!(
        tail(&released),
        [
            text("hold-released"),
            null(),
            text("2"),
            text("manual"),
            text("gone"),
            null(),
            null(),
            null(),
            null(),
            text(r#"{"orderId":"o","reservationRequestId":"r"}"#),
            Bind::Actor,
        ]
    );
    let consumed = insert(
        HOLD_CONSUMED,
        json!({"holdId": "hld_1", "reason": "ignored",
               "sourceRef": {"orderId": "o2", "reservationRequestId": "r2"}}),
        Some(&hold),
    );
    assert_eq!(consumed[4], text("hold-consumed"));
    assert_eq!(consumed[8], text("Stock consumed"));
    assert_eq!(
        consumed[13],
        text(r#"{"orderId":"o2","reservationRequestId":"r2"}"#)
    );
    assert_eq!(consumed[14], text("system"));
    let expired = insert(HOLD_EXPIRED, json!({"holdId": "hld_1"}), Some(&hold));
    assert_eq!(expired[8], text("Hold expired"));
    assert_eq!(expired[14], text("system"));
    let converted = insert(
        HOLD_CONVERTED,
        json!({"holdId": "hld_1", "sourceRef": {"orderId": 1}}),
        Some(&Hold {
            source_ref: Value::Null,
            ..hold
        }),
    );
    assert_eq!(converted[8], text("Hold converted"));
    assert_eq!(converted[13], null());
}

#[test]
fn the_payload_fallback_needs_an_account_item_and_integer_quantity() {
    let row = |payload: Value| fact(HOLD_RELEASED, payload);
    let hold = fallback(&row(json!({"holdId": "h", "accountId": "a", "itemId": "i",
        "quantity": 2.0, "purpose": "pos", "sourceRef": {"orderId": "o", "reservationRequestId": "r"}})))
    .unwrap()
    .unwrap();
    assert_eq!(hold.quantity.as_deref(), Some("2"));
    assert_eq!(hold.purpose.as_deref(), Some("pos"));
    let hold = fallback(&row(
        json!({"accountId": "a", "itemId": "i", "quantity": 2, "purpose": "bogus"}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(hold.purpose.as_deref(), Some("manual"));
    assert_eq!(hold.source_ref, Value::Null);
    for payload in [
        json!({"accountId": "a", "itemId": "i", "quantity": 2.5}),
        json!({"accountId": "a", "itemId": "i", "quantity": "2"}),
        json!({"accountId": 1, "itemId": "i", "quantity": 2}),
    ] {
        assert_eq!(fallback(&row(payload)), Ok(None));
    }
    assert_eq!(
        fallback(&row(
            json!({"accountId": "a", "itemId": "i", "quantity": 2, "purpose": ["order"]})
        )),
        Err(Refusal::ArrayBind("purpose"))
    );
}

#[test]
fn refusals_stall_instead_of_writing() {
    assert_eq!(
        plan(&fact(ITEM_CREATED, json!([1])), None),
        Err(Refusal::Data)
    );
    assert_eq!(
        plan(&fact(ITEM_CREATED, json!({"itemId": ["i"]})), None),
        Err(Refusal::ArrayBind("itemId"))
    );
    assert_eq!(
        plan(
            &fact(ITEM_ADJUSTED, json!({"itemId": "i", "note": {"a": 1}})),
            None
        ),
        Err(Refusal::ObjectBind("note"))
    );
    assert_eq!(
        plan(&fact("inventory.item.archived", json!([])), None),
        Ok(Plan::Skip)
    );
}

#[test]
fn the_actor_follows_the_system_marker() {
    assert_eq!(actor("usr_system_import"), "system");
    assert_eq!(actor("svc_system"), "system");
    assert_eq!(actor("usr_1"), "seller");
}
