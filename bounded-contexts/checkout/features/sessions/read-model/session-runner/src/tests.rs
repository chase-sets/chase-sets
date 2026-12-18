use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "checkout.session-ses_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn write(kind: &str, payload: Value) -> Statement {
    match plan(&fact(kind, payload)) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:checkout:v1"));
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
    let mut types = EVENT_TYPES.to_vec();
    handlers.sort_unstable();
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Checkout declares a truncating group over the one table, with no revision
/// of its own; the subscription is the module's own, not a declared one.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        !context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["projectionName"] == json!(PROJECTION))
    );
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
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    projectionName: "checkout.session-projection",
    handlers: buildCheckoutSessionProjectionHandlers(deps.db),
    streamPrefixes: ["checkout.session-"],
    checkpointBatchSize: 1,
  });"#
    ));
}

/// Each statement is the incumbent's text, in its order, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    let ordered = [
        STARTED_SQL,
        GOAL_SQL,
        PREVIEW_SQL,
        OPTION_SQL,
        ADDRESS_SQL,
        AUTHENTICITY_SQL,
        ORDERS_SQL,
        RESERVATIONS_SQL,
        PAYMENT_SQL,
        OFFER_SQL,
        CANCELLED_SQL,
    ];
    let at: Vec<usize> = ordered
        .iter()
        .map(|sql| {
            let quoted = format!("`{sql}`");
            assert_eq!(incumbent.matches(&quoted).count(), 1, "{sql}");
            incumbent.find(&quoted).unwrap()
        })
        .collect();
    assert!(at.windows(2).all(|w| w[0] < w[1]));
    assert_eq!(incumbent.matches(".query(").count(), ordered.len());
    // No handler reads the fact's timing.
    assert!(!incumbent.contains("event.timing"));
    for (text, count) in [
        (
            r#"data.optimizationGoal === "fewest-shipments" ? "fewest-shipments" : "lowest-total","#,
            2,
        ),
        (
            "JSON.stringify(data.fulfillmentPreviewSnapshot ?? null),",
            2,
        ),
        ("JSON.stringify(data.cartReadinessSnapshot ?? null),", 1),
        ("JSON.stringify(data.splitGroupHandoff ?? null),", 1),
        (
            "JSON.stringify(Array.isArray(data.lines) ? data.lines : []),",
            1,
        ),
        ("data.fulfillmentPreviewRevision ?? null,", 2),
        ("data.handoffExpiresAt ?? null,", 1),
        ("data.shippingAddress?.shippingAddressId ?? null,", 1),
        ("JSON.stringify(data.shippingAddress),", 1),
        (
            "JSON.stringify({
            selected: data.selected,
            quoteFingerprint: data.quoteFingerprint,
            selectedAt: data.selectedAt,
          }),",
            1,
        ),
        ("JSON.stringify(data.orderIds),", 1),
        (
            "JSON.stringify(Array.isArray(data.orderWriteCommitPositions) ? data.orderWriteCommitPositions : []),",
            1,
        ),
        (
            "[data.sessionId, JSON.stringify(Array.isArray(data.reservations) ? data.reservations : []), data.recordedAt],",
            1,
        ),
        ("[data.sessionId, data.paymentId, data.recordedAt],", 1),
        ("[data.sessionId, data.offerId, data.recordedAt],", 1),
        ("[data.sessionId, data.shippingOption, data.selectedAt],", 1),
        (
            "[data.sessionId, data.cancelledAt, releasedReservationIds],",
            1,
        ),
        (
            r#"const releasedReservationIds = Array.isArray(data.releasedReservationIds)
        ? data.releasedReservationIds.filter((holdId): holdId is string => typeof holdId === "string")
        : [];"#,
            1,
        ),
    ] {
        assert_eq!(incumbent.matches(text).count(), count, "{text}");
    }
}

#[test]
fn a_start_binds_every_column() {
    let started = write(
        STARTED,
        json!({
            "sessionId": "ses_1",
            "buyerAccountId": "acc_1",
            "sourceType": "cart",
            "optimizationGoal": "fewest-shipments",
            "fulfillmentPreviewRevision": 3,
            "cartReadinessSnapshot": {"n": 1e21, "ok": true},
            "splitGroupHandoff": "text",
            "shippingOption": "standard",
            "lines": [{"lineId": "l1", "quantity": 2.0}],
            "handoffExpiresAt": null,
            "createdAt": "2026-12-01T10:00:00Z",
        }),
    );
    assert_eq!(started.sql, STARTED_SQL);
    assert_eq!(
        started.values,
        vec![
            s("ses_1"),
            s("acc_1"),
            s("cart"),
            s("fewest-shipments"),
            s("3"),
            s("null"),
            s(r#"{"n":1e+21,"ok":true}"#),
            s(r#""text""#),
            s("standard"),
            s(r#"[{"lineId":"l1","quantity":2}]"#),
            None,
            s("2026-12-01T10:00:00Z"),
        ]
    );
    // Any goal but exactly fewest-shipments is lowest-total; lines that are
    // not an array are [].
    let minimal = write(
        STARTED,
        json!({"optimizationGoal": "FEWEST-SHIPMENTS", "lines": {"a": 1}}),
    );
    assert_eq!(minimal.values[3], s("lowest-total"));
    assert_eq!(minimal.values[5..8], [s("null"), s("null"), s("null")]);
    assert_eq!(minimal.values[9], s("[]"));
    assert_eq!(
        write(
            GOAL_SELECTED,
            json!({"sessionId": "ses_1", "selectedAt": AT})
        ),
        Statement {
            sql: GOAL_SQL,
            values: vec![s("ses_1"), s("lowest-total"), s(AT)],
        }
    );
}

#[test]
fn an_address_id_is_read_only_from_an_object() {
    let address = |value: Value| {
        write(
            ADDRESS_SET,
            json!({"sessionId": "s", "shippingAddress": value, "selectedAt": AT}),
        )
    };
    let values = address(json!({"shippingAddressId": 7, "line1": "1 Main"})).values;
    assert_eq!(values[..2], [s("s"), s("7")]);
    assert_eq!(values[3], s(AT));
    let stored: Value = serde_json::from_str(values[2].as_deref().unwrap()).unwrap();
    assert_eq!(stored, json!({"shippingAddressId": 7, "line1": "1 Main"}));
    for other in [json!("addr"), json!(["a"]), json!(5), json!(true)] {
        let values = address(other.clone()).values;
        assert_eq!(values[1], None);
        assert_eq!(values[2], Some(js::stringify(&other)));
    }
    // JSON.stringify(null) is "null"; JSON.stringify(undefined) binds NULL.
    assert_eq!(address(Value::Null).values[1..3], [None, s("null")]);
    assert_eq!(
        write(ADDRESS_SET, json!({"sessionId": "s"})).values[1..3],
        [None, None]
    );
    assert_eq!(
        plan(&fact(
            ADDRESS_SET,
            json!({"shippingAddress": {"shippingAddressId": {"id": 1}}})
        )),
        Err(Stall::ObjectBind("shippingAddressId"))
    );
}

#[test]
fn an_authenticity_choice_keeps_only_its_present_members() {
    let values = write(
        AUTHENTICITY_SELECTED,
        json!({"sessionId": "s", "selected": true, "quoteFingerprint": null, "selectedAt": AT, "extra": 1}),
    )
    .values;
    assert_eq!(values[0], s("s"));
    assert_eq!(values[2], s(AT));
    let stored: Value = serde_json::from_str(values[1].as_deref().unwrap()).unwrap();
    assert_eq!(
        stored,
        json!({"selected": true, "quoteFingerprint": null, "selectedAt": AT})
    );
    assert_eq!(
        write(
            AUTHENTICITY_SELECTED,
            json!({"sessionId": "s", "selected": [1]})
        )
        .values,
        vec![s("s"), s(r#"{"selected":[1]}"#), None]
    );
}

#[test]
fn orders_reservations_and_cancellations_bind_their_lists() {
    assert_eq!(
        write(
            ORDERS_CREATED,
            json!({"sessionId": "s", "orderIds": ["o1"], "orderWriteCommitPositions": "x", "recordedAt": AT})
        )
        .values,
        vec![s("s"), s(r#"["o1"]"#), s("[]"), s(AT), None]
    );
    // An absent orderIds is undefined: SQL NULL, which the column refuses.
    assert_eq!(
        write(ORDERS_CREATED, json!({"fulfillmentPreviewRevision": "r2"})).values,
        vec![None, None, s("[]"), None, s("r2")]
    );
    assert_eq!(
        write(
            RESERVATIONS_RECORDED,
            json!({"sessionId": "s", "reservations": [{"holdId": "h"}], "recordedAt": AT})
        )
        .values,
        vec![s("s"), s(r#"[{"holdId":"h"}]"#), s(AT)]
    );
    assert_eq!(
        write(
            CANCELLED,
            json!({"sessionId": "s", "cancelledAt": AT, "releasedReservationIds": ["h1", 2, null, {"a": 1}, ["h"], "q\"\\"]})
        )
        .values,
        vec![s("s"), s(AT), s(r#"{"h1","q\"\\"}"#)]
    );
    assert_eq!(
        write(CANCELLED, json!({"releasedReservationIds": "h1"})).values[2],
        s("{}")
    );
    assert_eq!(
        write(
            PAYMENT_STARTED,
            json!({"sessionId": "s", "paymentId": "pay_1", "recordedAt": AT})
        ),
        Statement {
            sql: PAYMENT_SQL,
            values: vec![s("s"), s("pay_1"), s(AT)],
        }
    );
    assert_eq!(
        write(OFFER_SUBMITTED, json!({"offerId": 5, "recordedAt": false})).values,
        vec![None, s("5"), s("false")]
    );
    assert_eq!(
        write(
            PREVIEW_RECORDED,
            json!({"fulfillmentPreviewRevision": "r1", "fulfillmentPreviewSnapshot": []})
        )
        .values,
        vec![None, s("r1"), s("[]"), None]
    );
    assert_eq!(
        write(OPTION_SELECTED, json!({"shippingOption": 0.1})).values,
        vec![None, s("0.1"), None]
    );
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(STARTED, json!({"sessionId": ["s"]}))),
        Err(Stall::ArrayBind("sessionId"))
    );
    assert_eq!(
        plan(&fact(PAYMENT_STARTED, json!({"paymentId": {"id": 1}}))),
        Err(Stall::ObjectBind("paymentId"))
    );
    assert_eq!(
        plan(&fact(CANCELLED, json!({"cancelledAt": [AT]}))),
        Err(Stall::ArrayBind("cancelledAt"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(&fact(STARTED, json!("text"))), Err(Stall::Data));
    assert_eq!(
        plan(&fact("checkout.session.expired", json!("text"))),
        Ok(None)
    );
    assert_eq!(plan(&fact("checkout.cart.line-added", json!({}))), Ok(None));
}
