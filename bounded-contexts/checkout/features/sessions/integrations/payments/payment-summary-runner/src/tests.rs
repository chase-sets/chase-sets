use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn values(kind: &str, data: Value) -> Option<Vec<Option<String>>> {
    plan(kind, &data, 3).unwrap().map(|s| s.values)
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:payments:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:checkout.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Checkout's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let mut types = EVENT_TYPES.to_vec();
    handlers.sort_unstable();
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Checkout declares the subscription and a truncating group over its one
/// table, with no revision of its own.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscriptions[0]["filterToEventTypes"], json!(true));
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
    assert_eq!(TRUNCATE, format!("TRUNCATE TABLE {}", OWNED_TABLES[0]));
}

/// Each statement is the incumbent's text.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../payment-summary-projection.ts");
    for sql in [CREATE, STATUS, REFUND] {
        assert!(incumbent.contains(&format!("`{sql}`")), "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 3);
    for (kind, status) in [
        (CAPTURED, "captured"),
        (FAILED, "failed"),
        (CANCELLED, "cancelled"),
        (DISPUTED, "disputed"),
    ] {
        assert!(incumbent.contains(&format!(
            "\"{kind}\": (event) => updatePaymentStatus(db, event, \"{status}\")"
        )));
    }
    assert!(incumbent.contains(
        "data.capturedAt ?? data.failedAt ?? data.cancelledAt ?? data.refundedAt ?? data.disputedAt ?? null"
    ));
}

#[test]
fn a_created_fact_binds_every_member_and_the_stream_version() {
    let planned = plan(
        CREATED,
        &json!({
            "paymentId": "pay_1",
            "buyerAccountId": "acc_1",
            // Keys in lexical order: the text is the same with or without serde_json's
            // preserve_order, and order_ids is jsonb.
            "orderIds": ["ord_1", {"big": 12345678901234567890u64, "n": 1.0}],
            "amount": "12.50",
            "currencyCode": "USD",
            "marketplaceCheckoutFeeAmount": "0.62",
            "processorClientSecret": null,
            "createdAt": AT,
        }),
        7,
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, CREATE);
    assert_eq!(
        planned.values,
        vec![
            Some("pay_1".into()),
            Some("acc_1".into()),
            Some(r#"["ord_1",{"big":12345678901234567000,"n":1}]"#.into()),
            Some("12.50".into()),
            Some("USD".into()),
            None,
            Some(AT.into()),
            Some("7".into()),
            Some("0.62".into()),
        ]
    );
}

/// A payment of before the fee was told, one without any, and one of nothing.
#[test]
fn a_fee_nobody_told_is_null_and_one_of_nothing_is_not() {
    let fee = |data: Value| values(CREATED, data).unwrap().pop().unwrap();
    assert_eq!(fee(json!({})), None);
    assert_eq!(fee(json!({"marketplaceCheckoutFeeAmount": null})), None);
    let none = json!({"marketplaceCheckoutFeeAmount": "0.00"});
    assert_eq!(fee(none).as_deref(), Some("0.00"));
}

/// `JSON.stringify(orderIds)` keeps undefined as NULL and turns any other
/// value into JSON text; other members take node-postgres's `prepareValue`.
#[test]
fn order_ids_are_json_text_and_members_bind_as_node_postgres_prepares_them() {
    let created = |data: Value| values(CREATED, data).unwrap();
    assert_eq!(created(json!({}))[2], None);
    assert_eq!(
        created(json!({"orderIds": null}))[2].as_deref(),
        Some("null")
    );
    assert_eq!(
        created(json!({"orderIds": "x"}))[2].as_deref(),
        Some(r#""x""#)
    );
    assert_eq!(
        created(json!({"orderIds": 1e21}))[2].as_deref(),
        Some("1e+21")
    );
    let v = created(json!({"paymentId": 7.0, "buyerAccountId": true, "amount": 0.1}));
    assert_eq!(v[0].as_deref(), Some("7"));
    assert_eq!(v[1].as_deref(), Some("true"));
    assert_eq!(v[3].as_deref(), Some("0.1"));
    assert_eq!(
        plan(CREATED, &json!({"amount": ["1"]}), 1),
        Err(Refusal::ArrayBind("amount"))
    );
    assert_eq!(
        plan(CREATED, &json!({"createdAt": {}}), 1),
        Err(Refusal::ObjectBind("createdAt"))
    );
}

#[test]
fn a_status_fact_binds_its_status_and_first_present_time() {
    for (kind, status, member) in [
        (CAPTURED, "captured", "capturedAt"),
        (FAILED, "failed", "failedAt"),
        (CANCELLED, "cancelled", "cancelledAt"),
        (DISPUTED, "disputed", "disputedAt"),
    ] {
        let planned = plan(kind, &json!({"paymentId": "pay_1", member: AT}), 4)
            .unwrap()
            .unwrap();
        assert_eq!(planned.sql, STATUS);
        assert_eq!(
            planned.values,
            vec![
                Some("pay_1".into()),
                Some(status.into()),
                Some(AT.into()),
                Some("4".into()),
            ]
        );
    }
    // Any of the five members serves any status, in `??` order: a null is
    // skipped, an empty string is chosen and then writes nothing.
    assert_eq!(
        values(
            CAPTURED,
            json!({"disputedAt": "d", "failedAt": null, "refundedAt": "r"})
        )
        .unwrap()[2]
            .as_deref(),
        Some("r")
    );
    assert_eq!(
        values(FAILED, json!({"capturedAt": "", "failedAt": AT})),
        None
    );
}

#[test]
fn a_falsy_time_writes_nothing_and_a_truthy_one_binds_as_given() {
    for falsy in [json!(""), json!(0), json!(0.0), json!(false)] {
        assert_eq!(values(CAPTURED, json!({"capturedAt": falsy})), None);
    }
    assert_eq!(values(CANCELLED, json!({"paymentId": "pay_1"})), None);
    assert_eq!(
        values(CAPTURED, json!({"capturedAt": true})).unwrap()[2].as_deref(),
        Some("true")
    );
    assert_eq!(
        values(CAPTURED, json!({"capturedAt": -1.5})).unwrap()[2].as_deref(),
        Some("-1.5")
    );
    assert_eq!(
        plan(CAPTURED, &json!({"capturedAt": []}), 1),
        Err(Refusal::ArrayBind("time"))
    );
    assert_eq!(
        plan(DISPUTED, &json!({"disputedAt": {}}), 1),
        Err(Refusal::ObjectBind("time"))
    );
    assert_eq!(
        plan(CAPTURED, &json!({"capturedAt": AT, "paymentId": ["p"]}), 1),
        Err(Refusal::ArrayBind("paymentId"))
    );
}

#[test]
fn a_refund_needs_a_truthy_time_and_amount() {
    assert_eq!(
        values(
            REFUNDED,
            json!({"paymentId": "pay_1", "refundedAt": AT, "refundedAmount": "5.00"})
        ),
        Some(vec![
            Some("pay_1".into()),
            Some("5.00".into()),
            Some(AT.into()),
            Some("3".into()),
        ])
    );
    assert_eq!(
        plan(
            REFUNDED,
            &json!({"refundedAt": AT, "refundedAmount": "1"}),
            1
        )
        .unwrap()
        .unwrap()
        .sql,
        REFUND
    );
    assert_eq!(values(REFUNDED, json!({"refundedAt": AT})), None);
    assert_eq!(
        values(REFUNDED, json!({"refundedAt": AT, "refundedAmount": ""})),
        None
    );
    assert_eq!(
        values(REFUNDED, json!({"refundedAt": AT, "refundedAmount": 0})),
        None
    );
    assert_eq!(values(REFUNDED, json!({"refundedAmount": "5"})), None);
    assert_eq!(
        values(REFUNDED, json!({"capturedAt": AT, "refundedAmount": 5})).unwrap()[1].as_deref(),
        Some("5")
    );
    assert_eq!(
        plan(
            REFUNDED,
            &json!({"refundedAt": AT, "refundedAmount": {"v": 1}}),
            1
        ),
        Err(Refusal::ObjectBind("refundedAmount"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(CAPTURED, &json!("text"), 1), Err(Refusal::Data));
    assert_eq!(plan(CREATED, &json!([]), 1), Err(Refusal::Data));
    assert_eq!(plan(REFUNDED, &Value::Null, 1), Err(Refusal::Data));
    assert_eq!(
        plan("payments.payment-authorized", &json!("text"), 1),
        Ok(None)
    );
}

#[test]
fn a_stored_fact_plans_with_its_stream_version() {
    let row = Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 12,
        position: 9,
        kind: DISPUTED.into(),
        payload: json!({"paymentId": "pay_1", "disputedAt": AT}),
        recorded_at: "2026-12-02T03:04:05.678Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    assert_eq!(
        statement(&row).unwrap().unwrap().values,
        vec![
            Some("pay_1".into()),
            Some("disputed".into()),
            Some(AT.into()),
            Some("12".into()),
        ]
    );
}
