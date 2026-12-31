use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.refund-ref_1".into(),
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

/// The replays are the incumbent subscriptions as Ordering's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_all_three_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
        (SUPPORT, &SUPPORT_EVENT_TYPES[..], SUPPORT_ORDER),
        (SETTLEMENT, &SETTLEMENT_EVENT_TYPES[..], SETTLEMENT_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:ordering.{PROJECTION}")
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
    const { assert!(PAYMENTS_ORDER < SUPPORT_ORDER && SUPPORT_ORDER < SETTLEMENT_ORDER) };
}

/// Ordering declares a replay-only group over the four tables, not required
/// during bootstrap and with no revision of its own, and registers the one
/// handler map for each subscription.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one money timeline group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([PAYMENTS.source, SUPPORT.source, SETTLEMENT.source])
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
    for replay in [PAYMENTS, SUPPORT, SETTLEMENT] {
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
    assert_eq!(
        index
            .matches(
                "    const moneyTimelineHandlers = buildOrderingMoneyTimelineProjectionHandlers(services.db);\n"
            )
            .count(),
        1
    );
    assert_eq!(index.matches("\"payments.ordering-order-money-timeline-projection\": () => moneyTimelineHandlers,\n          \"platform-operations.ordering-order-money-timeline-projection\": () => moneyTimelineHandlers,\n          \"settlement.ordering-order-money-timeline-projection\": () => moneyTimelineHandlers,\n").count(), 1);
    assert_eq!(index.matches("moneyTimelineHandlers").count(), 4);
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../money-timeline-projection.ts");
    assert_eq!(
        source.trim_end_matches('\n'),
        format!(
            r#"import type {{
  ChaseSetsEventPayloads,
  SupportRequestReturnDecidedPayload,
}} from "@chase-sets/event-core/public-event-payloads";
import {{ defineProjectorHandlers, type ProjectorHandlerMap }} from "@chase-sets/event-core/projector";
import type {{ PgQueryable }} from "@chase-sets/event-core-postgres";

const refundResolutionTypes = new Set(["full-refund", "partial-refund", "return-for-refund", "cancel-order"]);

function currencyCode(value: unknown): string {{
  return (
    String(value ?? "USD")
      .trim()
      .toUpperCase() || "USD"
  );
}}

export function buildOrderingMoneyTimelineProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{
  return {{
    ...defineProjectorHandlers<
      Pick<
        ChaseSetsEventPayloads,
        "payments.refund-requested" | "payments.refund-issued" | "payments.refund-failed" | "payments.payment-refunded"
      >
    >({{
      "payments.refund-requested": async (event) => {{
        const {{ data }} = event;
        const orderAmount = data.orderIds.length === 1 ? data.amount : null;

        for (const orderId of data.orderIds) {{
          await db.query(
            `{REQUESTED_SQL}`,
            [
              data.refundId,
              orderId,
              data.paymentId,
              orderAmount,
              currencyCode(data.currencyCode),
              data.requestedAt,
              event.streamVersion,
            ],
          );
        }}
      }},
      "payments.refund-issued": async (event) => {{
        const {{ data }} = event;
        await db.query(
          `{ISSUED_SQL}`,
          [data.refundId, data.issuedAt, event.streamVersion],
        );
      }},
      "payments.refund-failed": async (event) => {{
        const {{ data }} = event;
        await db.query(
          `{FAILED_SQL}`,
          [data.refundId, data.failedAt, event.streamVersion],
        );
      }},
      "payments.payment-refunded": async (event) => {{
        const {{ data }} = event;
        const cumulativeAmounts = data.refundedOrderAmounts ?? data.orderRefundAmounts ?? [];

        for (const orderAmount of cumulativeAmounts) {{
          await db.query(
            `{REFUNDED_SQL}`,
            [orderAmount.orderId, orderAmount.amount, currencyCode(data.currencyCode), data.refundedAt],
          );
        }}
      }},
    }}),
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
    "support.support-request.resolved": async (event) => {{
      const data = event.data as {{
        supportRequestId: string;
        resolution: {{ resolutionType: string; refundAmount?: string | null; resolvedAt: string }};
      }};
      const activeHold = refundResolutionTypes.has(data.resolution.resolutionType);
      await db.query(
        `{RESOLVED_SQL}`,
        [
          data.supportRequestId,
          data.resolution.resolutionType,
          data.resolution.refundAmount ?? null,
          activeHold,
          data.resolution.resolvedAt,
          event.streamVersion,
        ],
      );
    }},
    ...defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "support.support-request.return-decided">>({{
      "support.support-request.return-decided": async (event) => {{
        const {{ data }} = event;
        const refundsNothing = data.outcome === "none";
        await db.query(
          `{RETURN_DECIDED_SQL}`,
          [
            data.supportRequestId,
            refundsNothing ? "0.00" : data.refundAmount,
            refundsNothing,
            data.decidedAt,
            event.streamVersion,
          ],
        );
      }},
    }}),
    "support.support-request.closed": async (event) => {{
      const data = event.data as {{ supportRequestId: string; closedAt: string }};
      await db.query(
        `{CLOSED_SQL}`,
        [data.supportRequestId, data.closedAt, event.streamVersion],
      );
    }},
    "support.support-request.cancelled": async (event) => {{
      const data = event.data as {{ supportRequestId: string; cancelledAt: string }};
      await db.query(
        `{CANCELLED_SQL}`,
        [data.supportRequestId, data.cancelledAt, event.streamVersion],
      );
    }},
    "settlement.protection-coverage.settled.v1": async (event) => {{
      const data = event.data as {{ supportRequestId: string; occurredAt: string }};
      await db.query(
        `{COVERAGE_SQL}`,
        [data.supportRequestId, data.occurredAt, event.streamVersion],
      );
    }},
  }};
}}"#
        )
    );
}

fn requested(order: Option<&str>, amount: Option<&str>, currency: &str) -> Statement {
    Statement {
        sql: REQUESTED_SQL,
        values: vec![
            s("ref_1"),
            order.map(str::to_owned),
            s("pay_1"),
            amount.map(str::to_owned),
            s(currency),
            s(AT),
            s("3"),
        ],
    }
}

/// One row per order, the amount only for a single order, and the currency
/// trimmed, upper-cased and defaulted as the incumbent does.
#[test]
fn a_refund_request_writes_one_row_per_order() {
    let base = |orders: Value, extra: Value| {
        let mut data = json!({
            "refundId": "ref_1",
            "paymentId": "pay_1",
            "amount": "12.50",
            "currencyCode": " usd ",
            "requestedAt": AT,
            "orderIds": orders,
        });
        for (k, v) in extra.as_object().unwrap() {
            data[k] = v.clone();
        }
        steps(REFUND_REQUESTED, data)
    };
    assert_eq!(
        base(json!(["ord_1"]), json!({})),
        Ok(vec![requested(Some("ord_1"), Some("12.50"), "USD")])
    );
    assert_eq!(
        base(json!(["ord_1", 2, null]), json!({ "currencyCode": null })),
        Ok(vec![
            requested(Some("ord_1"), None, "USD"),
            requested(Some("2"), None, "USD"),
            requested(None, None, "USD"),
        ])
    );
    assert_eq!(
        base(
            json!(["o"]),
            json!({ "amount": 12.5, "currencyCode": "\u{feff}eur\u{a0}" })
        ),
        Ok(vec![requested(Some("o"), Some("12.5"), "EUR")])
    );
    assert_eq!(
        base(json!(["o"]), json!({ "currencyCode": "  " })),
        Ok(vec![requested(Some("o"), Some("12.50"), "USD")])
    );
    assert_eq!(
        base(json!(["o"]), json!({ "currencyCode": 7 })),
        Ok(vec![requested(Some("o"), Some("12.50"), "7")])
    );
    // The currency is read per row: no rows, no read.
    assert_eq!(
        base(json!([]), json!({ "currencyCode": "\u{85}eur" })),
        Ok(vec![])
    );
    // The amount is bound only for a single order.
    assert_eq!(
        base(json!(["a", "b"]), json!({ "amount": [1] })),
        Ok(vec![
            requested(Some("a"), None, "USD"),
            requested(Some("b"), None, "USD"),
        ])
    );
    assert_eq!(
        base(json!(["o"]), json!({ "amount": [1] })),
        Err(Stop::Stall("amount"))
    );
    assert_eq!(
        base(json!(["o"]), json!({ "currencyCode": "\u{85}eur" })),
        Err(Stop::Stall("currencyCode"))
    );
    assert_eq!(
        base(json!(["o"]), json!({ "currencyCode": "eu\u{df}" })),
        Err(Stop::Stall("currencyCode"))
    );
    assert_eq!(
        base(json!(["o"]), json!({ "currencyCode": {} })),
        Err(Stop::Stall("currencyCode"))
    );
    assert_eq!(
        base(json!("ord_1"), json!({})),
        Err(Stop::Stall("orderIds"))
    );
    assert_eq!(base(json!(""), json!({})), Ok(vec![]));
    assert_eq!(
        base(json!([["o"]]), json!({})),
        Err(Stop::Stall("orderIds"))
    );
    for orders in [json!(null), json!(1), json!({ "length": 1 }), json!(true)] {
        assert_eq!(base(orders, json!({})), Err(Stop::Throw("orderIds")));
    }
    assert_eq!(
        steps(REFUND_REQUESTED, json!({ "refundId": "r" })),
        Err(Stop::Throw("orderIds"))
    );
}

#[test]
fn issued_and_failed_refunds_update_every_order_row() {
    assert_eq!(
        steps(
            REFUND_ISSUED,
            json!({ "refundId": "ref_1", "issuedAt": AT })
        ),
        Ok(vec![Statement {
            sql: ISSUED_SQL,
            values: vec![s("ref_1"), s(AT), s("3")],
        }])
    );
    assert_eq!(
        steps(REFUND_FAILED, json!({ "refundId": 5 })),
        Ok(vec![Statement {
            sql: FAILED_SQL,
            values: vec![s("5"), None, s("3")],
        }])
    );
    assert_eq!(
        steps(REFUND_FAILED, json!({ "refundId": "r", "failedAt": {} })),
        Err(Stop::Stall("failedAt"))
    );
}

fn total(order: Option<&str>, amount: Option<&str>, currency: &str) -> Statement {
    Statement {
        sql: REFUNDED_SQL,
        values: vec![
            order.map(str::to_owned),
            amount.map(str::to_owned),
            s(currency),
            s(AT),
        ],
    }
}

/// The cumulative totals per order: `refundedOrderAmounts`, else
/// `orderRefundAmounts`, else none.
#[test]
fn a_payment_refund_records_each_orders_cumulative_total() {
    let refunded = |data: Value| steps(PAYMENT_REFUNDED, data);
    assert_eq!(
        refunded(json!({
            "refundedOrderAmounts": [{ "orderId": "a", "amount": "5.00" }, { "orderId": "b", "amount": 2 }],
            "orderRefundAmounts": [{ "orderId": "z", "amount": "1.00" }],
            "currencyCode": "cad",
            "refundedAt": AT,
        })),
        Ok(vec![
            total(Some("a"), Some("5.00"), "CAD"),
            total(Some("b"), Some("2"), "CAD"),
        ])
    );
    assert_eq!(
        refunded(json!({
            "refundedOrderAmounts": null,
            "orderRefundAmounts": [{ "orderId": "z" }],
            "refundedAt": AT,
        })),
        Ok(vec![total(Some("z"), None, "USD")])
    );
    assert_eq!(refunded(json!({ "refundedAt": AT })), Ok(vec![]));
    assert_eq!(
        refunded(json!({ "refundedOrderAmounts": [], "currencyCode": [] })),
        Ok(vec![])
    );
    assert_eq!(
        refunded(json!({ "refundedOrderAmounts": [null] })),
        Err(Stop::Throw("refundedOrderAmounts"))
    );
    // A primitive entry reads its members as undefined: NULL keys, which
    // PostgreSQL rejects on both sides.
    assert_eq!(
        refunded(json!({ "refundedOrderAmounts": ["a", 5, [1]], "refundedAt": AT })),
        Ok(vec![
            total(None, None, "USD"),
            total(None, None, "USD"),
            total(None, None, "USD"),
        ])
    );
    // A later null entry throws even after an entry the port would stall on.
    for amounts in [
        json!([{ "orderId": ["a"], "amount": "1" }, null]),
        json!([5, null]),
    ] {
        assert_eq!(
            refunded(json!({ "refundedOrderAmounts": amounts })),
            Err(Stop::Throw("refundedOrderAmounts"))
        );
    }
    assert_eq!(
        refunded(json!({
            "refundedOrderAmounts": [{ "orderId": "a", "amount": "1" }, null],
            "currencyCode": "\u{e9}",
        })),
        Err(Stop::Throw("refundedOrderAmounts"))
    );
    assert_eq!(
        refunded(json!({ "orderRefundAmounts": "ab" })),
        Err(Stop::Stall("refundedOrderAmounts"))
    );
    for amounts in [json!(1), json!({}), json!(false)] {
        assert_eq!(
            refunded(json!({ "refundedOrderAmounts": amounts })),
            Err(Stop::Throw("refundedOrderAmounts"))
        );
    }
    assert_eq!(
        refunded(json!({ "refundedOrderAmounts": [{ "orderId": ["a"] }] })),
        Err(Stop::Stall("orderId"))
    );
}

#[test]
fn an_opened_request_binds_its_members_in_order() {
    let data = json!({
        "supportRequestId": "sup_1",
        "orderId": "ord_1",
        "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s",
        "flowType": "item-not-received",
        "status": "opened",
        "openedAt": AT,
    });
    assert_eq!(
        steps(OPENED, data),
        Ok(vec![Statement {
            sql: OPENED_SQL,
            values: vec![
                s("sup_1"),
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
    assert_eq!(
        steps(OPENED, json!({ "supportRequestId": 6 })),
        Ok(vec![Statement {
            sql: OPENED_SQL,
            values: vec![s("6"), None, None, None, None, None, None, s("3")],
        }])
    );
    assert_eq!(
        steps(OPENED, json!({ "orderId": ["o"] })),
        Err(Stop::Stall("orderId"))
    );
}

fn resolution(kind: Option<&str>, amount: Option<&str>, hold: bool, at: Option<&str>) -> Statement {
    Statement {
        sql: RESOLVED_SQL,
        values: vec![
            s("sup_1"),
            kind.map(str::to_owned),
            amount.map(str::to_owned),
            s(&hold.to_string()),
            at.map(str::to_owned),
            s("3"),
        ],
    }
}

/// A refund resolution keeps the hold; any other releases it.
#[test]
fn a_resolution_keeps_the_hold_only_for_refunds() {
    let resolved = |resolution: Value| {
        steps(
            RESOLVED,
            json!({ "supportRequestId": "sup_1", "resolution": resolution }),
        )
    };
    for kind in REFUND_RESOLUTIONS {
        assert_eq!(
            resolved(json!({ "resolutionType": kind, "refundAmount": "3.00", "resolvedAt": AT })),
            Ok(vec![resolution(Some(kind), Some("3.00"), true, Some(AT))])
        );
    }
    assert_eq!(
        resolved(
            json!({ "resolutionType": "replacement", "refundAmount": null, "resolvedAt": AT })
        ),
        Ok(vec![resolution(Some("replacement"), None, false, Some(AT))])
    );
    assert_eq!(
        resolved(json!({ "resolutionType": 7 })),
        Ok(vec![resolution(Some("7"), None, false, None)])
    );
    // A primitive resolution reads every member as undefined.
    assert_eq!(
        resolved(json!("full-refund")),
        Ok(vec![resolution(None, None, false, None)])
    );
    assert_eq!(resolved(json!(null)), Err(Stop::Throw("resolution")));
    assert_eq!(
        steps(RESOLVED, json!({ "supportRequestId": "sup_1" })),
        Err(Stop::Throw("resolution"))
    );
    assert_eq!(
        resolved(json!({ "resolutionType": "full-refund", "refundAmount": [1] })),
        Err(Stop::Stall("refundAmount"))
    );
}

/// Only a decision that refunds nothing ends the hold, whatever amount it names.
#[test]
fn a_return_decision_binds_its_amount_and_whether_it_refunds_nothing() {
    let decided = |outcome: Value, amount: Value| {
        steps(
            RETURN_DECIDED,
            json!({
                "supportRequestId": "sup_1",
                "outcome": outcome,
                "refundAmount": amount,
                "decidedAt": AT,
            }),
        )
    };
    let bound = |amount: Option<&str>, nothing: bool| {
        Ok(vec![Statement {
            sql: RETURN_DECIDED_SQL,
            values: vec![
                s("sup_1"),
                amount.map(str::to_owned),
                s(&nothing.to_string()),
                s(AT),
                s("3"),
            ],
        }])
    };
    for (outcome, amount, expected) in [
        (json!("full"), json!(null), bound(None, false)),
        (json!("full"), json!("9.00"), bound(Some("9.00"), false)),
        (json!("part"), json!("7.50"), bound(Some("7.50"), false)),
        (json!("none"), json!(null), bound(Some("0.00"), true)),
        // The amount is not read.
        (json!("none"), json!(["7.50"]), bound(Some("0.00"), true)),
        (json!("newer"), json!("7.50"), bound(Some("7.50"), false)),
        (json!(["none"]), json!(null), bound(None, false)),
        (json!("part"), json!([1]), Err(Stop::Stall("refundAmount"))),
    ] {
        assert_eq!(decided(outcome, amount), expected);
    }
}

#[test]
fn closing_cancelling_and_coverage_bind_the_request_time_and_version() {
    for (kind, sql, at) in [
        (CLOSED, CLOSED_SQL, "closedAt"),
        (CANCELLED, CANCELLED_SQL, "cancelledAt"),
        (COVERAGE_SETTLED, COVERAGE_SQL, "occurredAt"),
    ] {
        assert_eq!(
            steps(kind, json!({ "supportRequestId": "sup_1", at: AT })),
            Ok(vec![Statement {
                sql,
                values: vec![s("sup_1"), s(AT), s("3")],
            }])
        );
        assert_eq!(
            steps(kind, json!({ "supportRequestId": { "id": 1 } })),
            Err(Stop::Stall("supportRequestId"))
        );
    }
}

#[test]
fn other_types_are_ignored_and_non_object_payloads_stall() {
    assert_eq!(plan(&fact("payments.payment-disputed", json!({}))), None);
    for kind in PAYMENTS_EVENT_TYPES
        .iter()
        .chain(&SUPPORT_EVENT_TYPES)
        .chain(&SETTLEMENT_EVENT_TYPES)
    {
        for payload in [json!(null), json!([]), json!("x")] {
            assert_eq!(
                plan(&fact(kind, payload)),
                Some(Err(Stop::Stall("payload")))
            );
        }
    }
}

/// Every statement the plan produces has its placeholder types, one per
/// value.
#[cfg(feature = "native-postgres")]
#[test]
fn each_statement_has_one_type_per_value() {
    for (kind, data) in [
        (REFUND_REQUESTED, json!({ "orderIds": ["o"] })),
        (REFUND_ISSUED, json!({})),
        (REFUND_FAILED, json!({})),
        (PAYMENT_REFUNDED, json!({ "refundedOrderAmounts": [{}] })),
        (OPENED, json!({})),
        (RESOLVED, json!({ "resolution": {} })),
        (RETURN_DECIDED, json!({})),
        (CLOSED, json!({})),
        (CANCELLED, json!({})),
        (COVERAGE_SETTLED, json!({})),
    ] {
        for statement in steps(kind, data).unwrap() {
            let types = crate::postgres::types(statement.sql).unwrap();
            assert_eq!(types.len(), statement.values.len(), "{kind}");
        }
    }
}
