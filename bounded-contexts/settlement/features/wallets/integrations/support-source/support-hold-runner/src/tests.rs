use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 3,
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

fn steps(kind: &str, data: Value) -> Result<Vec<Statement>, Stop> {
    plan(&fact(kind, data)).unwrap()
}

fn hold(
    id: &str,
    order: &str,
    buyer: &str,
    seller: &str,
    flow: &str,
    status: &str,
    at: &str,
) -> Statement {
    Statement {
        sql: FRAUD_INSERT_SQL,
        values: vec![
            s(id),
            s(&format!("hold_{id}")),
            s(order),
            s(buyer),
            s(seller),
            s(flow),
            s(status),
            s(at),
            s("3"),
        ],
    }
}

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            r["projectionName"] == json!(replay.projection)
                && r["sourceContextName"] == json!(replay.source)
        })
        .collect();
    let [s] = found.as_slice() else {
        panic!("one {} runner", replay.source);
    };
    s
}

/// The replays are the incumbent subscriptions as Settlement's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_all_three_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
        (SETTLEMENT, &SETTLEMENT_EVENT_TYPES[..], SETTLEMENT_ORDER),
        (SUPPORT, &SUPPORT_EVENT_TYPES[..], SUPPORT_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:settlement.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v1", replay.source)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut expected = events.to_vec();
        expected.sort_unstable();
        assert_eq!(handlers, expected);
    }
    const { assert!(PAYMENTS_ORDER < SETTLEMENT_ORDER && SETTLEMENT_ORDER < SUPPORT_ORDER) };
}

/// Settlement declares a replay-only group over the one table, not required
/// during bootstrap and with no revision of its own, and registers each
/// subscription's own handlers.
#[test]
fn the_context_declares_the_group_reset_and_table() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one support hold group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([SUPPORT.source, PAYMENTS.source, SETTLEMENT.source])
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 3);
    for replay in [PAYMENTS, SETTLEMENT, SUPPORT] {
        let found: Vec<&&Value> = subscriptions
            .iter()
            .filter(|s| s["sourceContextName"] == json!(replay.source))
            .collect();
        let [s] = found.as_slice() else {
            panic!("one {} subscription", replay.source);
        };
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["filterToEventTypes"], json!(true));
        assert!(s.get("sourceContextMount").is_none());
        assert!(s.get("streamPrefixes").is_none());
    }
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(index.matches("        \"platform-operations.settlement-support-hold-projection\": () =>\n          buildSettlementSupportHoldProjectionHandlers(services.db),\n        \"payments.settlement-support-hold-projection\": () => buildSettlementSupportHoldProjectionHandlers(services.db),\n        \"settlement.settlement-support-hold-projection\": () =>\n          buildSettlementSupportHoldProjectionHandlers(services.db),\n").count(), 1);
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../support-source-projection.ts");
    assert_eq!(
        source.trim_end_matches('\n'),
        format!(
            r#"import type {{ ProjectorHandlerMap }} from "@chase-sets/event-core/projector";
import type {{ PgQueryable }} from "@chase-sets/event-core-postgres";

const refundResolutionTypes = new Set(["full-refund", "partial-refund", "return-for-refund", "cancel-order"]);

export function createSettlementSupportHoldId(supportRequestId: string): string {{
  return `hold_${{supportRequestId.replace(/^sup_/, "")}}`;
}}

function fraudHoldSourceId(params: Readonly<{{ sourceId: string; orderId: string; sellerAccountId: string }}>) {{
  const raw = `fraud_${{params.sourceId}}_${{params.orderId}}_${{params.sellerAccountId}}`;
  return raw.replaceAll(/[^a-zA-Z0-9_]+/g, "_").replaceAll(/^_+|_+$/g, "");
}}

async function insertFraudHolds(
  db: PgQueryable,
  params: Readonly<{{
    sourceId: string;
    orderIds: readonly string[];
    buyerAccountId: string;
    sellerPayouts: readonly Readonly<{{ orderId: string; sellerAccountId: string }}>[];
    flowType: string;
    status: string;
    openedAt: string;
    streamVersion: number;
  }}>,
) {{
  const orderIds = new Set(params.orderIds);
  const sellerPayouts = params.sellerPayouts.filter((payout) => orderIds.has(payout.orderId));

  for (const payout of sellerPayouts) {{
    const sourceId = fraudHoldSourceId({{
      sourceId: params.sourceId,
      orderId: payout.orderId,
      sellerAccountId: payout.sellerAccountId,
    }});
    await db.query(
      `{FRAUD_INSERT_SQL}`,
      [
        sourceId,
        createSettlementSupportHoldId(sourceId),
        payout.orderId,
        params.buyerAccountId,
        payout.sellerAccountId,
        params.flowType,
        params.status,
        params.openedAt,
        params.streamVersion,
      ],
    );
  }}
}}

async function releaseFraudReviewHolds(
  db: PgQueryable,
  params: Readonly<{{ providerReviewId: string; releasedAt: string; streamVersion: number }}>,
) {{
  const sourcePrefix = fraudHoldSourceId({{ sourceId: params.providerReviewId, orderId: "", sellerAccountId: "" }});
  await db.query(
    `{RELEASE_REVIEW_SQL}`,
    [`${{sourcePrefix}}%`, params.releasedAt, params.streamVersion],
  );
}}

async function releaseChargebackHolds(
  db: PgQueryable,
  params: Readonly<{{ providerDisputeId: string; releasedAt: string; streamVersion: number }}>,
) {{
  const sourcePrefix = fraudHoldSourceId({{ sourceId: params.providerDisputeId, orderId: "", sellerAccountId: "" }});
  await db.query(
    `{RELEASE_CHARGEBACK_SQL}`,
    [`${{sourcePrefix}}%`, params.releasedAt, params.streamVersion],
  );
}}

export function buildSettlementSupportHoldProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{
  return {{
    "support.support-request.opened": async (event) => {{
      const data = event.data as {{
        supportRequestId: string;
        orderId: string;
        buyerAccountId: string;
        sellerAccountId: string;
        flowType: string;
        status: string;
        openedAt: string;
      }};

      await db.query(
        `{OPENED_SQL}`,
        [
          data.supportRequestId,
          createSettlementSupportHoldId(data.supportRequestId),
          data.orderId,
          data.buyerAccountId,
          data.sellerAccountId,
          data.flowType,
          data.status,
          data.openedAt,
          event.streamVersion,
        ],
      );
    }},
    "support.support-request.escalated": async (event) => {{
      const data = event.data as {{
        supportRequestId: string;
        escalatedAt: string;
      }};

      await db.query(
        `{ESCALATED_SQL}`,
        [data.supportRequestId, data.escalatedAt, event.streamVersion],
      );
    }},
    "support.support-request.resolved": async (event) => {{
      const data = event.data as {{
        supportRequestId: string;
        resolution: {{
          resolutionType: string;
          resolvedAt: string;
        }};
      }};
      const keepHold = refundResolutionTypes.has(data.resolution.resolutionType);

      await db.query(
        `{RESOLVED_SQL}`,
        [
          data.supportRequestId,
          data.resolution.resolutionType,
          keepHold,
          data.resolution.resolvedAt,
          event.streamVersion,
        ],
      );
    }},
    "support.support-request.closed": async (event) => {{
      const data = event.data as {{
        supportRequestId: string;
        closedAt: string;
      }};

      await db.query(
        `{CLOSED_SQL}`,
        [data.supportRequestId, data.closedAt, event.streamVersion],
      );
    }},
    "support.support-request.cancelled": async (event) => {{
      const data = event.data as {{
        supportRequestId: string;
        cancelledAt: string;
      }};

      await db.query(
        `{CANCELLED_SQL}`,
        [data.supportRequestId, data.cancelledAt, event.streamVersion],
      );
    }},
    "settlement.protection-coverage.settled.v1": async (event) => {{
      // The correlated support hold releases only after Settlement's own allocation
      // reconciliation is durable: the ProtectionCoverage aggregate emits this fact
      // after the seller and platform postings are committed (ADR 0022), never
      // merely because Payments reported a refund. Keyed by supportRequestId, released
      // exactly once.
      const data = event.data as {{
        supportRequestId: string;
        occurredAt: string;
      }};

      await db.query(
        `{COVERAGE_SQL}`,
        [data.supportRequestId, data.occurredAt, event.streamVersion],
      );
    }},
    "payments.payment-fraud-warning-received": async (event) => {{
      const data = event.data as {{
        orderIds: string[];
        buyerAccountId: string;
        sellerPayouts: readonly Readonly<{{ orderId: string; sellerAccountId: string }}>[];
        earlyFraudWarningId: string;
        receivedAt: string;
      }};
      await insertFraudHolds(db, {{
        sourceId: data.earlyFraudWarningId,
        orderIds: data.orderIds,
        buyerAccountId: data.buyerAccountId,
        sellerPayouts: data.sellerPayouts,
        flowType: "stripe-early-fraud-warning",
        status: "opened",
        openedAt: data.receivedAt,
        streamVersion: event.streamVersion,
      }});
    }},
    "payments.payment-fraud-review-opened": async (event) => {{
      const data = event.data as {{
        orderIds: string[];
        buyerAccountId: string;
        sellerPayouts: readonly Readonly<{{ orderId: string; sellerAccountId: string }}>[];
        providerReviewId: string;
        openedAt: string;
      }};
      await insertFraudHolds(db, {{
        sourceId: data.providerReviewId,
        orderIds: data.orderIds,
        buyerAccountId: data.buyerAccountId,
        sellerPayouts: data.sellerPayouts,
        flowType: "stripe-radar-review",
        status: "opened",
        openedAt: data.openedAt,
        streamVersion: event.streamVersion,
      }});
    }},
    "payments.payment-fraud-review-closed": async (event) => {{
      const data = event.data as {{
        providerReviewId: string;
        outcome: string | null;
        closedAt: string;
      }};
      if (data.outcome === "approved") {{
        await releaseFraudReviewHolds(db, {{
          providerReviewId: data.providerReviewId,
          releasedAt: data.closedAt,
          streamVersion: event.streamVersion,
        }});
      }}
    }},
    "payments.payment-disputed": async (event) => {{
      const data = event.data as {{
        orderIds: string[];
        buyerAccountId: string;
        sellerPayouts: readonly Readonly<{{ orderId: string; sellerAccountId: string }}>[];
        paymentId?: string | null;
        providerDisputeId?: string | null;
        disputeLifecycleState: string;
        disputedAt: string;
      }};
      const providerDisputeId = data.providerDisputeId ?? data.paymentId ?? event.id;
      if (data.disputeLifecycleState === "won") {{
        await releaseChargebackHolds(db, {{
          providerDisputeId,
          releasedAt: data.disputedAt,
          streamVersion: event.streamVersion,
        }});
        return;
      }}
      await insertFraudHolds(db, {{
        sourceId: providerDisputeId,
        orderIds: data.orderIds,
        buyerAccountId: data.buyerAccountId,
        sellerPayouts: data.sellerPayouts,
        flowType: "stripe-chargeback",
        status: data.disputeLifecycleState,
        openedAt: data.disputedAt,
        streamVersion: event.streamVersion,
      }});
    }},
  }};
}}"#
        )
    );
}

#[test]
fn support_requests_open_and_move_their_hold() {
    assert_eq!(
        steps(
            OPENED,
            json!({
                "supportRequestId": "sup_sup_1", "orderId": "ord_1", "buyerAccountId": "acc_b",
                "sellerAccountId": "acc_s", "flowType": "item-not-received", "status": "opened",
                "openedAt": AT,
            })
        ),
        Ok(vec![Statement {
            sql: OPENED_SQL,
            values: vec![
                s("sup_sup_1"),
                s("hold_sup_1"),
                s("ord_1"),
                s("acc_b"),
                s("acc_s"),
                s("item-not-received"),
                s("opened"),
                s(AT),
                s("3"),
            ],
        }])
    );
    for (kind, sql, at) in [
        (ESCALATED, ESCALATED_SQL, "escalatedAt"),
        (CLOSED, CLOSED_SQL, "closedAt"),
        (CANCELLED, CANCELLED_SQL, "cancelledAt"),
        (COVERAGE_SETTLED, COVERAGE_SQL, "occurredAt"),
    ] {
        assert_eq!(
            steps(kind, json!({ "supportRequestId": 7, at: AT })),
            Ok(vec![Statement {
                sql,
                values: vec![s("7"), s(AT), s("3")]
            }])
        );
        assert_eq!(
            steps(kind, json!({})),
            Ok(vec![Statement {
                sql,
                values: vec![None, None, s("3")]
            }])
        );
    }
}

#[test]
fn an_opened_request_without_a_string_id_throws() {
    for id in [json!(null), json!(5), json!(["sup_1"])] {
        assert_eq!(
            steps(OPENED, json!({ "supportRequestId": id })),
            Err(Stop::Throw("supportRequestId"))
        );
    }
    assert_eq!(
        steps(OPENED, json!({})),
        Err(Stop::Throw("supportRequestId"))
    );
}

#[test]
fn a_resolution_keeps_the_hold_only_for_refunds() {
    let resolved = |resolution: Value| {
        steps(
            RESOLVED,
            json!({ "supportRequestId": "sup_1", "resolution": resolution }),
        )
    };
    for (kind, keep) in [
        ("full-refund", "true"),
        ("partial-refund", "true"),
        ("return-for-refund", "true"),
        ("cancel-order", "true"),
        ("replacement", "false"),
        ("Full-refund", "false"),
    ] {
        assert_eq!(
            resolved(json!({ "resolutionType": kind, "resolvedAt": AT })),
            Ok(vec![Statement {
                sql: RESOLVED_SQL,
                values: vec![s("sup_1"), s(kind), s(keep), s(AT), s("3")],
            }])
        );
    }
    assert_eq!(
        resolved(json!("full-refund")),
        Ok(vec![Statement {
            sql: RESOLVED_SQL,
            values: vec![s("sup_1"), None, s("false"), None, s("3")],
        }])
    );
    assert_eq!(resolved(json!(null)), Err(Stop::Throw("resolution")));
    assert_eq!(
        steps(RESOLVED, json!({ "supportRequestId": "sup_1" })),
        Err(Stop::Throw("resolution"))
    );
    assert_eq!(
        resolved(json!({ "resolutionType": ["full-refund"] })),
        Err(Stop::Stall("resolutionType"))
    );
}

#[test]
fn fraud_facts_hold_each_matching_payout_in_order() {
    let data = json!({
        "orderIds": ["ord 1", 2, "ord_3"],
        "buyerAccountId": "acc_b",
        "sellerPayouts": [
            { "orderId": "ord_3", "sellerAccountId": "acc-s.3" },
            { "orderId": "ord_x", "sellerAccountId": "acc_x" },
            { "orderId": 2.0, "sellerAccountId": "acc_2" },
            "ord 1",
            [1],
            { "orderId": "ord 1", "sellerAccountId": "acc_1" },
        ],
        "earlyFraudWarningId": "_issfr_9/x__",
        "providerReviewId": "prv_1",
        "receivedAt": AT,
        "openedAt": "2026-12-02T00:00:00.000Z",
    });
    assert_eq!(
        steps(FRAUD_WARNING, data.clone()),
        Ok(vec![
            hold(
                "fraud__issfr_9_x___ord_3_acc_s_3",
                "ord_3",
                "acc_b",
                "acc-s.3",
                "stripe-early-fraud-warning",
                "opened",
                AT
            ),
            hold(
                "fraud__issfr_9_x___2_acc_2",
                "2",
                "acc_b",
                "acc_2",
                "stripe-early-fraud-warning",
                "opened",
                AT
            ),
            hold(
                "fraud__issfr_9_x___ord_1_acc_1",
                "ord 1",
                "acc_b",
                "acc_1",
                "stripe-early-fraud-warning",
                "opened",
                AT
            ),
        ])
    );
    assert_eq!(
        steps(REVIEW_OPENED, data)
            .unwrap()
            .into_iter()
            .map(|h| (
                h.values[0].clone(),
                h.values[5].clone(),
                h.values[7].clone()
            ))
            .collect::<Vec<_>>(),
        ["ord_3_acc_s_3", "2_acc_2", "ord_1_acc_1"]
            .map(|tail| (
                s(&format!("fraud_prv_1_{tail}")),
                s("stripe-radar-review"),
                s("2026-12-02T00:00:00.000Z")
            ))
            .to_vec()
    );
}

#[test]
fn fraud_reads_throw_or_stall_as_the_incumbent_reads_them() {
    let base = |orders: Value, payouts: Value| json!({ "orderIds": orders, "sellerPayouts": payouts, "earlyFraudWarningId": "w", "buyerAccountId": "b", "receivedAt": AT });
    assert_eq!(
        steps(FRAUD_WARNING, base(json!(null), json!([]))),
        Err(Stop::Throw("orderIds"))
    );
    assert_eq!(
        steps(FRAUD_WARNING, base(json!({}), json!([]))),
        Err(Stop::Throw("orderIds"))
    );
    assert_eq!(
        steps(FRAUD_WARNING, base(json!("ab"), json!([]))),
        Err(Stop::Stall("orderIds"))
    );
    assert_eq!(
        steps(FRAUD_WARNING, base(json!([]), json!("x"))),
        Err(Stop::Throw("sellerPayouts"))
    );
    assert_eq!(
        steps(FRAUD_WARNING, base(json!([]), json!(null))),
        Err(Stop::Throw("sellerPayouts"))
    );
    assert_eq!(
        steps(
            FRAUD_WARNING,
            base(json!(["o"]), json!([{ "orderId": "x" }, null]))
        ),
        Err(Stop::Throw("sellerPayouts"))
    );
    assert_eq!(
        steps(
            FRAUD_WARNING,
            base(json!(["o"]), json!([{ "orderId": "x" }]))
        ),
        Ok(vec![])
    );
    assert_eq!(
        steps(
            FRAUD_WARNING,
            base(json!([null]), json!([{ "orderId": null }]))
        )
        .unwrap()
        .into_iter()
        .map(|h| (
            h.values[0].clone(),
            h.values[2].clone(),
            h.values[4].clone()
        ))
        .collect::<Vec<_>>(),
        vec![(s("fraud_w_null_undefined"), None, None)]
    );
    assert_eq!(
        steps(
            FRAUD_WARNING,
            base(json!([[1]]), json!([{ "orderId": [1] }]))
        ),
        Ok(vec![])
    );
    let mut nested = base(
        json!(["o"]),
        json!([{ "orderId": "o", "sellerAccountId": { "id": 1 } }]),
    );
    assert_eq!(
        steps(FRAUD_WARNING, nested.clone()),
        Err(Stop::Stall("sellerAccountId"))
    );
    nested["sellerPayouts"][0]["sellerAccountId"] = json!("s");
    nested["earlyFraudWarningId"] = json!(["w"]);
    assert_eq!(
        steps(FRAUD_WARNING, nested.clone()),
        Err(Stop::Stall("sourceId"))
    );
    nested["earlyFraudWarningId"] = json!("w");
    nested["buyerAccountId"] = json!(["b"]);
    assert_eq!(
        steps(FRAUD_WARNING, nested),
        Err(Stop::Stall("buyerAccountId"))
    );
}

#[test]
fn approvals_and_won_disputes_release_by_source_prefix() {
    assert_eq!(
        steps(
            REVIEW_CLOSED,
            json!({ "providerReviewId": "prv 1", "outcome": "approved", "closedAt": AT })
        ),
        Ok(vec![Statement {
            sql: RELEASE_REVIEW_SQL,
            values: vec![s("fraud_prv_1%"), s(AT), s("3")]
        }])
    );
    for outcome in [json!("declined"), json!(null), json!("Approved")] {
        assert_eq!(
            steps(
                REVIEW_CLOSED,
                json!({ "providerReviewId": "prv_1", "outcome": outcome })
            ),
            Ok(vec![])
        );
    }
    let won = |data: Value| steps(DISPUTED, data).unwrap()[0].values[0].clone();
    assert_eq!(
        won(
            json!({ "providerDisputeId": "dp_1", "paymentId": "pay_1", "disputeLifecycleState": "won" })
        ),
        s("fraud_dp_1%")
    );
    assert_eq!(
        won(
            json!({ "providerDisputeId": null, "paymentId": "pay_1", "disputeLifecycleState": "won" })
        ),
        s("fraud_pay_1%")
    );
    assert_eq!(
        won(json!({ "disputeLifecycleState": "won" })),
        s("fraud_evt_1%")
    );
    assert_eq!(
        won(json!({ "providerDisputeId": "", "disputeLifecycleState": "won" })),
        s("fraud%")
    );
    assert_eq!(
        won(json!({ "providerDisputeId": 12, "disputeLifecycleState": "won", "disputedAt": AT })),
        s("fraud_12%")
    );
    assert_eq!(
        steps(
            DISPUTED,
            json!({
                "paymentId": "pay_1", "disputeLifecycleState": "needs_response", "disputedAt": AT,
                "orderIds": ["o"], "buyerAccountId": "b", "sellerPayouts": [{ "orderId": "o", "sellerAccountId": "s" }],
            })
        ),
        Ok(vec![hold(
            "fraud_pay_1_o_s",
            "o",
            "b",
            "s",
            "stripe-chargeback",
            "needs_response",
            AT
        )])
    );
}

#[test]
fn a_non_object_payload_stalls() {
    for payload in [json!(null), json!("sup_1"), json!(3), json!([])] {
        for kind in [OPENED, DISPUTED, COVERAGE_SETTLED] {
            assert_eq!(steps(kind, payload.clone()), Err(Stop::Stall("payload")));
        }
    }
}

#[test]
fn other_types_pass_by() {
    assert_eq!(plan(&fact("payments.payment-created", json!({}))), None);
}
