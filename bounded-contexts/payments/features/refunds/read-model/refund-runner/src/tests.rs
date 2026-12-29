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

fn values(kind: &str, payload: Value) -> Vec<Option<String>> {
    plan(&fact(kind, payload)).unwrap().unwrap().values
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn requested() -> Value {
    json!({
        "refundId": "rfd_1",
        "paymentId": "pay_1",
        "orderIds": ["ord_1", "ord_2"],
        "amount": "12.50",
        "currencyCode": "usd",
        "reason": "requested_by_customer",
        "processorName": "stripe",
        "requestedAt": AT,
        "causation": {
            "remedyId": "rem_1",
            "coverageId": "cov_1",
            "allocation": {
                "fundingKind": "split",
                "sellerFundedAmount": "10.00",
                "platformFundedAmount": "2.50",
            },
            "refundTrigger": "support",
            "reasonCode": "damaged",
        },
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

/// Payments declares no group for this projection, so the runtime's implicit
/// group (revision 1, no owned table) resets by replay alone. Its handler set
/// is the refund runtime's own, over the context's pool, which the worker
/// makes projection-aware.
#[test]
fn the_context_declares_no_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        !context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["projectionName"] == json!(PROJECTION))
    );
    assert_eq!(REPLAY.revision, 1);
    let groups = include_str!(
        "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
    );
    assert!(groups.contains(
        r#"    .map((projection) => ({
      projectionName: projection.projectionName,
      projectionRevision: 1,
      sourceContextNames: [entry.contextName],
      ownedTables: [],
      requiredDuringBootstrap: false,
    }));"#
    ));
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "payments-refund-projection",
        handlers: buildRefundProjectionHandlers(deps.db),
      }),"#
    ));
    let services = include_str!("../../../../../support/runtime-support/services.ts");
    assert!(services.contains("  const db = pool as PgQueryable;\n"));
    assert!(services.contains(
        "  const refunds = createRefundRuntime({\n    eventStore,\n    checkpointStore,\n    db,\n"
    ));
}

/// The handlers, their statements and binds, the causation flattening and
/// the untyped handler map are the incumbent text this crate ports, so a
/// change to any of them fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts");
    let pinned = [
        r##"function causationColumns(causation: PaymentRefundCausationPayload | null | undefined): RefundCausationColumns {
  return {
    remedyId: causation?.remedyId ?? null,
    coverageId: causation?.coverageId ?? null,
    fundingKind: causation?.allocation?.fundingKind ?? null,
    sellerFundedAmount: causation?.allocation?.sellerFundedAmount ?? null,
    platformFundedAmount: causation?.allocation?.platformFundedAmount ?? null,
    refundTrigger: causation?.refundTrigger ?? null,
    reasonCode: causation?.reasonCode ?? null,
  };
}
"##
        .to_string(),
        format!(
            r##"    "payments.refund-requested": async (event) => {{
      const {{ data }} = event;
      const causation = causationColumns(data.causation);

      await db.query(
        `{REQUESTED_SQL}`,
        [
          data.refundId,
          data.paymentId,
          JSON.stringify(data.orderIds),
          data.amount,
          data.currencyCode,
          data.reason,
          data.processorName,
          causation.remedyId,
          causation.coverageId,
          causation.fundingKind,
          causation.sellerFundedAmount,
          causation.platformFundedAmount,
          causation.refundTrigger,
          causation.reasonCode,
          data.requestedAt,
          event.streamVersion,
        ],
      );
    }},
"##
        ),
        format!(
            r##"    "payments.refund-issued": async (event) => {{
      const {{ data }} = event;

      await db.query(
        `{ISSUED_SQL}`,
        [
          data.refundId,
          data.processorRefundReference,
          data.processorStatus,
          data.issuedAt,
          event.streamVersion,
          // Null when the processor returned the whole refund.
          data.balanceCreditRefundAmount ?? null,
        ],
      );
    }},
"##
        ),
        format!(
            r##"    "payments.refund-failed": async (event) => {{
      const {{ data }} = event;

      await db.query(
        `{FAILED_SQL}`,
        [
          data.refundId,
          data.processorStatus,
          data.failureCode,
          data.failureMessage,
          data.failedAt,
          event.streamVersion,
        ],
      );
    }},
"##
        ),
    ];
    for slice in &pinned {
        assert!(projection.contains(slice.as_str()), "{slice}");
    }
    let projector = include_str!("../../../../../../../contracts/event-core/projector.ts");
    assert!(projector.contains(
        r##"  const untypedHandlers: Record<string, ProjectorHandler> = {};
  for (const [eventType, handler] of Object.entries(handlers)) {
    if (handler) {
      untypedHandlers[eventType] = handler as ProjectorHandler;
    }
  }
  return untypedHandlers;
"##
    ));
}

#[test]
fn a_request_binds_every_member_and_its_causation() {
    let planned = plan(&fact(REQUESTED, requested())).unwrap().unwrap();
    assert_eq!(planned.sql, REQUESTED_SQL);
    assert_eq!(
        planned.values,
        vec![
            s("rfd_1"),
            s("pay_1"),
            s(r#"["ord_1","ord_2"]"#),
            s("12.50"),
            s("usd"),
            s("requested_by_customer"),
            s("stripe"),
            s("rem_1"),
            s("cov_1"),
            s("split"),
            s("10.00"),
            s("2.50"),
            s("support"),
            s("damaged"),
            s(AT),
            s("4"),
        ]
    );
}

/// `causation?.x ?? null` over a missing, null or primitive causation or
/// allocation is null; `??` keeps `false`, `0` and `""`.
#[test]
fn causation_members_follow_optional_chaining() {
    let causation_binds = |causation: Option<Value>| {
        let mut payload = requested();
        match causation {
            Some(c) => payload["causation"] = c,
            None => {
                payload.as_object_mut().unwrap().remove("causation");
            }
        }
        values(REQUESTED, payload)[7..14].to_vec()
    };
    let none = vec![None; 7];
    for causation in [
        None,
        Some(Value::Null),
        Some(json!("rem")),
        Some(json!(3)),
        Some(json!(true)),
        Some(json!(["rem_1"])),
        Some(json!({})),
    ] {
        assert_eq!(causation_binds(causation.clone()), none, "{causation:?}");
    }
    assert_eq!(
        causation_binds(Some(json!({
            "remedyId": false,
            "coverageId": 0,
            "allocation": "split",
            "refundTrigger": "",
            "reasonCode": null,
        }))),
        vec![s("false"), s("0"), None, None, None, s(""), None]
    );
    assert_eq!(
        causation_binds(Some(json!({
            "allocation": {"fundingKind": 1.0, "sellerFundedAmount": 1e21, "platformFundedAmount": 2.5e-7},
        }))),
        vec![None, None, s("1"), s("1e+21"), s("2.5e-7"), None, None]
    );
}

/// Each bind is node-postgres's text: a number through `String`, a boolean
/// as `true` or `false`, undefined and null as NULL.
#[test]
fn binds_are_the_driver_text() {
    let mut payload = requested();
    payload["refundId"] = json!(42);
    payload["amount"] = json!(12.5);
    payload["reason"] = json!(true);
    payload["paymentId"] = Value::Null;
    payload.as_object_mut().unwrap().remove("processorName");
    let bound = values(REQUESTED, payload);
    assert_eq!(bound[0], s("42"));
    assert_eq!(bound[1], None);
    assert_eq!(bound[3], s("12.5"));
    assert_eq!(bound[5], s("true"));
    assert_eq!(bound[6], None);
}

/// `JSON.stringify(data.orderIds)` for any value, and undefined for a
/// missing one. The column is jsonb, so the store orders the members; the
/// payload here is already in its order.
#[test]
fn order_ids_are_their_json_text() {
    let order_ids = |ids: Option<Value>| {
        let mut payload = requested();
        match ids {
            Some(v) => payload["orderIds"] = v,
            None => {
                payload.as_object_mut().unwrap().remove("orderIds");
            }
        }
        values(REQUESTED, payload)[2].clone()
    };
    assert_eq!(order_ids(None), None);
    assert_eq!(order_ids(Some(Value::Null)), s("null"));
    assert_eq!(order_ids(Some(json!("ord_1"))), s(r#""ord_1""#));
    assert_eq!(order_ids(Some(json!([]))), s("[]"));
    assert_eq!(
        order_ids(Some(json!([1.0, {"a": "\u{1F0CF}", "b": 2.50}]))),
        s(r#"[1,{"a":"🃏","b":2.5}]"#)
    );
}

#[test]
fn issued_and_failed_bind_their_members() {
    let mut payload = json!({
        "refundId": "rfd_1",
        "processorRefundReference": "re_1",
        "processorStatus": "succeeded",
        "issuedAt": AT,
    });
    // Without a wallet part, with a null one and with one.
    for (part, stored) in [
        (None, None),
        (Some(json!(null)), None),
        (Some(json!("4.50")), s("4.50")),
    ] {
        if let Some(part) = part {
            payload["balanceCreditRefundAmount"] = part;
        }
        let issued = plan(&fact(ISSUED, payload.clone())).unwrap().unwrap();
        assert_eq!(issued.sql, ISSUED_SQL);
        assert_eq!(
            issued.values,
            vec![s("rfd_1"), s("re_1"), s("succeeded"), s(AT), s("4"), stored]
        );
    }
    let failed = plan(&fact(
        FAILED,
        json!({"refundId": "rfd_1", "processorStatus": "failed", "failureCode": null, "failedAt": AT}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(failed.sql, FAILED_SQL);
    assert_eq!(
        failed.values,
        vec![s("rfd_1"), s("failed"), None, None, s(AT), s("4")]
    );
}

#[test]
fn other_types_are_passed_over() {
    assert_eq!(plan(&fact("payments.refund-viewed", json!({}))), Ok(None));
    assert_eq!(plan(&fact("payments.payment-captured", json!(3))), Ok(None));
}

/// A payload that is not an object, and array or object binds, stall.
#[test]
fn unported_shapes_stop() {
    for payload in [json!(null), json!([1]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            assert_eq!(plan(&fact(kind, payload.clone())), Err(Stop::Data));
        }
    }
    let mut payload = requested();
    payload["amount"] = json!(["12.50"]);
    assert_eq!(
        plan(&fact(REQUESTED, payload)),
        Err(Stop::ArrayBind("amount"))
    );
    let mut payload = requested();
    payload["causation"]["allocation"]["fundingKind"] = json!({"k": 1});
    assert_eq!(
        plan(&fact(REQUESTED, payload)),
        Err(Stop::ObjectBind("fundingKind"))
    );
    assert_eq!(
        plan(&fact(ISSUED, json!({"refundId": "rfd_1", "issuedAt": {}}))),
        Err(Stop::ObjectBind("issuedAt"))
    );
    assert_eq!(
        plan(&fact(FAILED, json!({"failureMessage": ["a"]}))),
        Err(Stop::ArrayBind("failureMessage"))
    );
}
