use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");
const INDEX: &str = include_str!("../../../../../../index.ts");
const PROJECTION_TS: &str = include_str!("../../source-projection.ts");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn written(kind: &str, data: Value) -> Result<(&'static str, Vec<Option<String>>), Stop> {
    match plan(&fact(kind, data))? {
        Some(Planned::Write(Statement { sql, values })) => Ok((sql, values)),
        other => panic!("{other:?}"),
    }
}

/// The orders a warning cancels in turn.
fn warned(data: Value) -> Result<Vec<Value>, Stop> {
    let row = fact(WARNING, data);
    let Some(Planned::Warning(warning)) = plan(&row)? else {
        panic!();
    };
    Ok(warning
        .cancels()
        .map(|cancel| {
            assert_eq!(cancel.origin, Origin::FraudWarning);
            assert_eq!(cancel.reason, &Value::Null);
            assert_eq!(cancel.at, row.payload.get("receivedAt"));
            cancel.order.unwrap().clone()
        })
        .collect())
}

#[test]
fn the_replay_matches_the_worker_graph_contract_and_the_context() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    let context: Value = serde_json::from_str(MANIFEST).unwrap();
    let named = |within: &Value, list: &str| -> Value {
        let found: Vec<_> = within[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["projectionName"] == json!(PROJECTION))
            .collect();
        assert_eq!(found.len(), 1);
        found[0].clone()
    };
    assert!(REPLAY.valid());
    let runner = named(&contract, "runners");
    assert_eq!(runner["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(runner["handlerKind"], json!("projection"));
    assert_eq!(runner["sourceContextName"], json!(REPLAY.source));
    assert_eq!(runner["targetContextName"], json!(REPLAY.target));
    assert_eq!(runner["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(runner["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(runner["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        runner["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(runner[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(runner["inlineApply"], json!(false));
    assert_eq!(runner["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{}", REPLAY.target, REPLAY.projection)
    );
    let group = named(&context, "projectionGroups");
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    // Its handlers append, but it is not declared a reaction.
    assert!(group.get("handlerKind").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscription = named(&context, "eventSubscriptions");
    assert_eq!(subscription["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscription["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(subscription["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscription["filterToEventTypes"], json!(true));
}

/// The incumbent rules this port follows, by the FNV-1a hash of each one's
/// text. The order source runner pins the cancellation it shares. A change to a
/// rule fails here: port it, then pin its new hash.
#[test]
fn the_rules_are_the_incumbent_text() {
    let pins = [
        (
            INDEX,
            "        \"payments.fulfillment-payment-fraud-source-projection\": () =>",
            "        \"platform-operations.fulfillment-support-return-source-projection\"",
            0x2a08_5261_8872_2e6b,
        ),
        (
            PROJECTION_TS,
            "    \"payments.payment-fraud-warning-received\": async",
            "    \"ordering.order.ready-for-fulfillment-recorded\"",
            0xdd7b_80bf_ff9e_5024,
        ),
    ];
    let changed: Vec<_> = pins
        .iter()
        .filter_map(|(text, from, to, pin): &(&str, &str, &str, u64)| {
            let text = text.replace('\r', "");
            let start = text.find(from).unwrap();
            let end = start + text[start..].find(to).unwrap();
            let hash = text[start..end]
                .bytes()
                .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
                });
            (hash != *pin).then(|| format!("{from}|{to} {hash:#018x}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn every_statement_is_the_incumbent_text() {
    let source = PROJECTION_TS.replace('\r', "");
    for sql in [OPENED_SQL, CLOSED_SQL] {
        assert_eq!(source.matches(&format!("`{sql}`,\n")).count(), 1, "{sql}");
    }
}

#[test]
fn a_review_binds_its_members_and_the_facts_version() {
    let data = json!({
        "providerReviewId": "prv_1", "paymentId": "pay_1", "orderIds": ["ord_1", "ord_2"],
        "buyerAccountId": "acc_b", "openedAt": "at-1", "outcome": "approved", "closedAt": "at-2",
    });
    let orders = "[\"ord_1\",\"ord_2\"]";
    assert_eq!(
        written(OPENED, data.clone()),
        Ok((
            OPENED_SQL,
            vec![
                s("prv_1"),
                s("pay_1"),
                s(orders),
                s("acc_b"),
                s("at-1"),
                s("4")
            ]
        ))
    );
    assert_eq!(
        written(CLOSED, data),
        Ok((
            CLOSED_SQL,
            vec![s("prv_1"), s("approved"), s("at-2"), s("4")]
        ))
    );
    // Missing orders are none, and any others are kept as they are.
    for (given, bound) in [
        (json!(null), "[]"),
        (json!([]), "[]"),
        (json!("ord_1"), "\"ord_1\""),
        (json!({ "a": 1 }), "{\"a\":1}"),
        (json!(false), "false"),
    ] {
        let (_, values) = written(OPENED, json!({ "orderIds": given })).unwrap();
        assert_eq!(values, [None, None, s(bound), None, None, s("4")]);
    }
    let (_, values) = written(OPENED, json!({})).unwrap();
    assert_eq!(values[2], s("[]"));
    let refused = written(CLOSED, json!({ "outcome": {} }));
    assert_eq!(refused, Err(Stop::Coercion));
}

#[test]
fn a_warning_cancels_each_order_it_iterates() {
    let of = |orders: Value| warned(json!({ "orderIds": orders, "receivedAt": AT }));
    assert_eq!(warned(json!({})), Ok(vec![]));
    assert_eq!(of(json!(null)), Ok(vec![]));
    let twice = vec![json!("ord_1"), json!("ord_2"), json!("ord_1")];
    assert_eq!(of(json!(twice)), Ok(twice));
    // An element is passed on as it is; the lookup binds or refuses it.
    let odd = vec![json!(null), json!(5), json!([])];
    assert_eq!(of(json!(odd)), Ok(odd));
    // A string gives its characters.
    let characters = ["o", "\u{1f600}", "1"].map(|c| json!(c)).to_vec();
    assert_eq!(of(json!("o\u{1f600}1")), Ok(characters));
    for refused in [json!(5), json!(false), json!({ "0": "ord_1" })] {
        assert_eq!(of(refused), Err(Stop::Poison));
    }
}

#[test]
fn another_type_passes_by_and_a_payload_that_is_no_object_stalls() {
    for kind in [
        "payments.payment-captured",
        "payments.payment-fraud-review-closed.v2",
    ] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(Stop::Data));
        }
    }
}
