use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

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

fn planned(kind: &str, payload: Value) -> Statement {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn created() -> Value {
    json!({
        "paymentId": "pay_1",
        "buyerAccountId": "acc_buyer",
        "orderIds": ["ord_1", "ord_2"],
        "orderRefundCaps": [{"amount": "10.00", "orderId": "ord_1"}],
        "amount": "12.50",
        "balanceCreditAmount": "1.00",
        "processorAmount": "11.50",
        "marketplaceSalesFeeAmount": "0.50",
        "marketplaceCheckoutFeeAmount": "0.25",
        "marketplaceCheckoutFeePolicyVersion": "v1",
        "marketplaceCheckoutFeeQuoteFingerprint": "fp_1",
        "paymentMethodCategory": "card",
        "savedCheckoutInstrumentId": "ins_1",
        "sellerNetAmount": "11.00",
        "sellerPayoutAmount": "10.75",
        "sellerPayouts": [{"sellerAccountId": "acc_seller"}],
        "currencyCode": "usd",
        "processorName": "stripe",
        "processorPaymentKind": "checkout-session",
        "processorPaymentReference": "pi_1",
        "processorClientSecret": "cs_1",
        "processorRedirectUrl": "https://example.test/pay",
        "processorStatus": "requires_action",
        "threeDSecureRequest": "any",
        "threeDSecureReasonCodes": ["high-value"],
        "sourceContext": "checkout",
        "sourceReferenceId": "chk_1",
        "createdAt": AT,
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:payments:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:payments.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Payments' worker graph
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
        r#"      createProjectionHandlerSet({
        projectionName: "payments-payment-projection",
        handlers: buildPaymentProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement with its binds is the incumbent text this crate ports, in
/// its order, so a change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    let pinned = [
        (
            CREATED_SQL,
            r#"      [
        data.paymentId,
        data.buyerAccountId,
        JSON.stringify(data.orderIds),
        JSON.stringify(Array.isArray(data.orderRefundCaps) ? data.orderRefundCaps : []),
        data.amount,
        data.balanceCreditAmount,
        data.processorAmount,
        data.marketplaceSalesFeeAmount,
        data.marketplaceCheckoutFeeAmount,
        data.marketplaceCheckoutFeePolicyVersion ?? null,
        data.marketplaceCheckoutFeeQuoteFingerprint ?? null,
        data.paymentMethodCategory ?? null,
        data.savedCheckoutInstrumentId ?? null,
        data.sellerNetAmount,
        data.sellerPayoutAmount ?? data.sellerNetAmount,
        JSON.stringify(Array.isArray(data.sellerPayouts) ? data.sellerPayouts : []),
        data.currencyCode,
        data.processorName,
        pending ? null : (data.processorPaymentKind ?? "payment-intent"),
        pending ? null : data.processorPaymentReference,
        pending ? null : data.processorClientSecret,
        pending ? null : (data.processorRedirectUrl ?? null),
        pending ? "provider-pending" : data.processorStatus,
        data.threeDSecureRequest ?? null,
        JSON.stringify(Array.isArray(data.threeDSecureReasonCodes) ? data.threeDSecureReasonCodes : []),
        data.sourceContext,
        data.sourceReferenceId,
        data.createdAt,
        event.streamVersion,
        pending ? "provider-pending" : "pending-confirmation",
      ],"#,
        ),
        (
            REJECTED_SQL,
            r#"        [paymentId, rejectedAt, event.streamVersion, processorPaymentReference ?? null],"#,
        ),
        (
            AUTHORIZED_SQL,
            r#"        [data.paymentId, data.processorStatus, data.authorizedAt, event.streamVersion],"#,
        ),
        (
            CAPTURED_SQL,
            r#"        [data.paymentId, data.processorStatus, data.capturedAt, event.streamVersion],"#,
        ),
        (
            FAILED_SQL,
            r#"        [
          data.paymentId,
          data.processorStatus,
          data.failureCode,
          data.failureMessage,
          data.failedAt,
          event.streamVersion,
        ],"#,
        ),
        (
            CANCELLED_SQL,
            r#"        [data.paymentId, data.cancelledAt, event.streamVersion],"#,
        ),
        (
            REFUNDED_SQL,
            r#"          [
            data.paymentId,
            data.processorStatus,
            data.refundedAt,
            // Refunds recorded before cumulative tracking carry only `amount`, which was the cumulative figure then.
            data.refundedAmount ?? data.amount,
            JSON.stringify(Array.isArray(data.refundedOrderAmounts) ? data.refundedOrderAmounts : []),
            event.streamVersion,
          ],"#,
        ),
        (
            DISPUTED_SQL,
            r#"        [
          data.paymentId,
          data.processorStatus,
          data.disputeStatus,
          data.disputeMessage,
          data.disputedAt,
          event.streamVersion,
        ],"#,
        ),
        (
            LIABILITY_SQL,
            r#"        [
          data.paymentId,
          data.status,
          data.authenticationResult,
          data.radarRiskLevel,
          data.recordedAt,
          event.streamVersion,
        ],"#,
        ),
    ];
    let mut from = 0;
    for (sql, binds) in pinned {
        let text = format!("`{sql}`,\n{binds}\n");
        let at = incumbent[from..]
            .find(&text)
            .unwrap_or_else(|| panic!("{text}"));
        from += at + text.len();
    }
    assert_eq!(incumbent.matches(".query(").count(), 9);
    assert!(incumbent.contains(
        r#"    const pending = event.type === "payments.payment.creation-recorded.v1";"#
    ));
    assert!(incumbent.contains(
        r#"    "payments.payment-created": projectCreation,
    "payments.payment.creation-recorded.v1": projectCreation,
"#
    ));
    // Every handled type names its handler once; the pinned statements above
    // are in this order.
    let handlers: Vec<usize> = [
        "payments.payment.provider-rejected.v1",
        "payments.payment-authorized",
        "payments.payment-captured",
        "payments.payment-failed",
        "payments.payment-cancelled",
        "payments.payment-refunded",
        "payments.payment-disputed",
        "payments.payment-liability-shift-recorded",
    ]
    .iter()
    .map(|kind| {
        incumbent
            .find(&format!("\"{kind}\": async (event) => {{"))
            .unwrap_or_else(|| panic!("{kind}"))
    })
    .collect();
    assert!(handlers.is_sorted());
    assert_eq!(incumbent.matches("async (event) => {").count(), 9);
}

#[test]
fn a_creation_binds_every_member() {
    let statement = planned("payments.payment-created", created());
    assert_eq!(statement.sql, CREATED_SQL);
    assert_eq!(
        statement.values,
        vec![
            s("pay_1"),
            s("acc_buyer"),
            s(r#"["ord_1","ord_2"]"#),
            s(r#"[{"amount":"10.00","orderId":"ord_1"}]"#),
            s("12.50"),
            s("1.00"),
            s("11.50"),
            s("0.50"),
            s("0.25"),
            s("v1"),
            s("fp_1"),
            s("card"),
            s("ins_1"),
            s("11.00"),
            s("10.75"),
            s(r#"[{"sellerAccountId":"acc_seller"}]"#),
            s("usd"),
            s("stripe"),
            s("checkout-session"),
            s("pi_1"),
            s("cs_1"),
            s("https://example.test/pay"),
            s("requires_action"),
            s("any"),
            s(r#"["high-value"]"#),
            s("checkout"),
            s("chk_1"),
            s(AT),
            s("4"),
            s("pending-confirmation"),
        ]
    );
}

/// Recorded before its provider attempt, a creation has no processor facts,
/// even if the payload carries some.
#[test]
fn a_recorded_creation_is_pending() {
    let mut payload = created();
    payload["processorClientSecret"] = json!({"unread": true});
    let statement = planned("payments.payment.creation-recorded.v1", payload);
    let full = planned("payments.payment-created", created()).values;
    assert_eq!(statement.sql, CREATED_SQL);
    assert_eq!(statement.values[..18], full[..18]);
    assert_eq!(
        statement.values[18..23],
        [None, None, None, None, s("provider-pending")]
    );
    assert_eq!(statement.values[23..29], full[23..29]);
    assert_eq!(statement.values[29], s("provider-pending"));
}

/// `??` falls through on a missing or null member only, a list that is not an
/// array is empty, and missing order ids bind NULL.
#[test]
fn a_sparse_creation_takes_the_incumbent_defaults() {
    let mut payload = created();
    let members = payload.as_object_mut().unwrap();
    for name in [
        "orderIds",
        "orderRefundCaps",
        "marketplaceCheckoutFeePolicyVersion",
        "sellerPayoutAmount",
        "threeDSecureReasonCodes",
        "sourceContext",
    ] {
        members.remove(name);
    }
    payload["sellerPayouts"] = json!({"0": "acc_seller"});
    payload["processorPaymentKind"] = Value::Null;
    payload["sourceReferenceId"] = Value::Null;
    let values = planned("payments.payment-created", payload).values;
    assert_eq!(values[2], None);
    assert_eq!(values[3], s("[]"));
    assert_eq!(values[9], None);
    assert_eq!(values[14], s("11.00"));
    assert_eq!(values[15], s("[]"));
    assert_eq!(values[18], s("payment-intent"));
    assert_eq!(values[24], s("[]"));
    assert_eq!(values[25], None);
    assert_eq!(values[26], None);

    let mut payload = created();
    payload["orderIds"] = Value::Null;
    payload["sellerPayoutAmount"] = json!("");
    payload["processorPaymentKind"] = json!(false);
    payload["amount"] = json!(12.5);
    payload["processorAmount"] = json!(1e21);
    let values = planned("payments.payment-created", payload).values;
    assert_eq!(values[2], s("null"));
    assert_eq!(values[4], s("12.5"));
    assert_eq!(values[6], s("1e+21"));
    assert_eq!(values[14], s(""));
    assert_eq!(values[18], s("false"));
}

#[test]
fn each_update_binds_its_members() {
    let data = json!({
        "paymentId": "pay_1",
        "processorStatus": "status",
        "processorPaymentReference": "pi_1",
        "rejectedAt": "r", "authorizedAt": "a", "capturedAt": "c", "failedAt": "f",
        "cancelledAt": "x", "refundedAt": "e", "disputedAt": "d", "recordedAt": "l",
        "failureCode": "code", "failureMessage": "message",
        "refundedAmount": "2.50",
        "refundedOrderAmounts": [{"orderId": "ord_1"}],
        "disputeStatus": "needs_response", "disputeMessage": null,
        "status": "shifted", "authenticationResult": "authenticated", "radarRiskLevel": "normal",
    });
    for (kind, sql, values) in [
        (
            "payments.payment.provider-rejected.v1",
            REJECTED_SQL,
            vec![s("pay_1"), s("r"), s("4"), s("pi_1")],
        ),
        (
            "payments.payment-authorized",
            AUTHORIZED_SQL,
            vec![s("pay_1"), s("status"), s("a"), s("4")],
        ),
        (
            "payments.payment-captured",
            CAPTURED_SQL,
            vec![s("pay_1"), s("status"), s("c"), s("4")],
        ),
        (
            "payments.payment-failed",
            FAILED_SQL,
            vec![
                s("pay_1"),
                s("status"),
                s("code"),
                s("message"),
                s("f"),
                s("4"),
            ],
        ),
        (
            "payments.payment-cancelled",
            CANCELLED_SQL,
            vec![s("pay_1"), s("x"), s("4")],
        ),
        (
            "payments.payment-refunded",
            REFUNDED_SQL,
            vec![
                s("pay_1"),
                s("status"),
                s("e"),
                s("2.50"),
                s(r#"[{"orderId":"ord_1"}]"#),
                s("4"),
            ],
        ),
        (
            "payments.payment-disputed",
            DISPUTED_SQL,
            vec![
                s("pay_1"),
                s("status"),
                s("needs_response"),
                None,
                s("d"),
                s("4"),
            ],
        ),
        (
            "payments.payment-liability-shift-recorded",
            LIABILITY_SQL,
            vec![
                s("pay_1"),
                s("shifted"),
                s("authenticated"),
                s("normal"),
                s("l"),
                s("4"),
            ],
        ),
    ] {
        assert_eq!(
            planned(kind, data.clone()),
            Statement { sql, values },
            "{kind}"
        );
    }
    assert_eq!(
        planned(
            "payments.payment-refunded",
            json!({"refundedOrderAmounts": "ord_1"})
        )
        .values[4],
        s("[]")
    );
    assert_eq!(
        planned("payments.payment.provider-rejected.v1", json!({})).values[3],
        None
    );
}

/// A refund recorded before cumulative tracking carries only `amount`; a
/// missing or null cumulative figure falls back to it, any other value does not.
#[test]
fn a_refund_without_a_cumulative_amount_uses_its_amount() {
    let refunded = |data| planned("payments.payment-refunded", data).values[3].clone();
    assert_eq!(refunded(json!({"amount": "12.50"})), s("12.50"));
    assert_eq!(
        refunded(json!({"amount": "12.50", "refundedAmount": null})),
        s("12.50")
    );
    assert_eq!(
        refunded(json!({"amount": "1.00", "refundedAmount": "12.50"})),
        s("12.50")
    );
    assert_eq!(
        refunded(json!({"amount": "1.00", "refundedAmount": ""})),
        s("")
    );
    assert_eq!(refunded(json!({})), None);
}

/// Every statement has as many placeholders as binds.
#[test]
fn the_binds_fill_the_placeholders() {
    for kind in EVENT_TYPES {
        let statement = planned(kind, json!({}));
        let highest = (1..=99)
            .rev()
            .find(|n| statement.sql.contains(&format!("${n}")))
            .unwrap();
        assert_eq!(statement.values.len(), highest, "{kind}");
    }
}

#[test]
fn other_types_are_passed_over() {
    for kind in ["payments.payment-viewed", "payments.refund-issued"] {
        assert_eq!(plan(&fact(kind, json!(3))), Ok(None));
    }
}

/// A payload that is not an object, and array or object binds, stall.
#[test]
fn unported_shapes_stop() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
    for (member, value) in [
        ("amount", json!(["12.50"])),
        ("processorClientSecret", json!({"a": 1})),
        ("threeDSecureRequest", json!([])),
    ] {
        let mut payload = created();
        payload[member] = value;
        assert_eq!(
            plan(&fact("payments.payment-created", payload)),
            Err(Stop::Coercion(member))
        );
    }
    for kind in EVENT_TYPES {
        assert_eq!(
            plan(&fact(kind, json!({"paymentId": ["pay_1"]}))),
            Err(Stop::Coercion("paymentId")),
            "{kind}"
        );
    }
}
