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

/// The release of an order's fraud warnings that follows each of its warnings and wins.
fn warnings(order: &str, at: &str) -> Statement {
    Statement {
        sql: RELEASE_WARNINGS_SQL,
        values: vec![s(order), s(at)],
    }
}

/// The release that follows each fact of a request's or an order's refund.
fn refunded_holds(request: Option<&str>, order: Option<&str>) -> Statement {
    Statement {
        sql: RELEASE_REFUNDED_SQL,
        values: vec![request.map(str::to_owned), order.map(str::to_owned)],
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

/// Settlement declares a replay-only group over the two tables, not required
/// during bootstrap and at the replays' revision, and registers each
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
    assert_eq!(group["projectionRevision"], json!(PAYMENTS.revision));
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
            r#"import {{ defineProjectorHandlers, type ProjectorHandlerMap }} from "@chase-sets/event-core/projector";
import type {{ ChaseSetsEventPayloads }} from "@chase-sets/event-core/public-event-payloads";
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

/** Replaying the closing fact restates its row, so a win recorded before wins had their own reason gets it. */
async function releaseChargebackHolds(
  db: PgQueryable,
  params: Readonly<{{ providerDisputeId: string; releasedAt: string; streamVersion: number; releaseReason: string }}>,
) {{
  const sourcePrefix = fraudHoldSourceId({{ sourceId: params.providerDisputeId, orderId: "", sellerAccountId: "" }});
  await db.query(
    `{RELEASE_CHARGEBACK_SQL}`,
    [`${{sourcePrefix}}%`, params.releasedAt, params.streamVersion, params.releaseReason],
  );
}}

/**
 * A won dispute settles what an early fraud warning on the same sale feared, so
 * the two never hold it together, whichever arrives first. An order has one paid
 * payment, so its order and seller name the sale. Another dispute, or the same
 * one reopened, holds the sale by its own row.
 */
async function releaseWarningsOfWonDisputes(
  db: PgQueryable,
  params: Readonly<{{ orderIds: readonly string[]; releasedAt: string }}>,
) {{
  for (const orderId of params.orderIds) {{
    await db.query(
      `{RELEASE_WARNINGS_SQL}`,
      [orderId, params.releasedAt],
    );
  }}
}}

/** A refund's cost is in the wallet: as the seller's own debit, or as the coverage settled for a support request. */
async function recordRefundPosting(
  db: PgQueryable,
  params: Readonly<{{ postingId: string; supportRequestId: string | null; postedAt: string }}>,
) {{
  await db.query(
    `{REFUND_POSTED_SQL}`,
    [params.postingId, params.supportRequestId, params.postedAt],
  );
}}

/**
 * Releases the support holds of a request or an order whose refund is in the wallet,
 * with whatever part of the sale was not refunded. Runs after each fact that can
 * complete the pair, so their order does not matter. The refund ids are the ones
 * Payments derives (`refundIdForSupportRequest`, `refundIdForCancelledOrder`), and a
 * refund of the order made for any other reason releases nothing.
 */
async function releaseRefundedSupportHolds(
  db: PgQueryable,
  params: Readonly<{{ supportRequestId: string | null; orderId: string | null }}>,
) {{
  await db.query(
    `{RELEASE_REFUNDED_SQL}`,
    [params.supportRequestId, params.orderId],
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
      if (keepHold) await releaseRefundedSupportHolds(db, {{ supportRequestId: data.supportRequestId, orderId: null }});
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
    "settlement.wallet.ledger-entry-posted": async (event) => {{
      const data = event.data as {{
        ledgerEntryId: string;
        kind: string;
        direction: string;
        orderId?: string | null;
        postedAt: string;
      }};
      if (data.kind !== "refund" || data.direction !== "debit") return;

      await recordRefundPosting(db, {{
        postingId: data.ledgerEntryId,
        supportRequestId: null,
        postedAt: data.postedAt,
      }});
      await releaseRefundedSupportHolds(db, {{ supportRequestId: null, orderId: data.orderId ?? null }});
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
      await releaseWarningsOfWonDisputes(db, {{ orderIds: data.orderIds, releasedAt: data.receivedAt }});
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
        disputeMessage?: string | null;
        disputedAt: string;
      }};
      const providerDisputeId = data.providerDisputeId ?? data.paymentId ?? event.id;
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
      if (data.disputeLifecycleState !== "won") return;

      // An inquiry that closed without a chargeback reads as won too, but nothing was
      // decided in the seller's favor, so a fraud warning keeps its own hold.
      await releaseChargebackHolds(db, {{
        providerDisputeId,
        releasedAt: data.disputedAt,
        streamVersion: event.streamVersion,
        releaseReason: data.disputeMessage === "won" ? "stripe-dispute-won" : "stripe-inquiry-closed",
      }});
      await releaseWarningsOfWonDisputes(db, {{ orderIds: data.orderIds, releasedAt: data.disputedAt }});
    }},
    ...defineProjectorHandlers<
      Pick<
        ChaseSetsEventPayloads,
        | "support.support-request.refund-released.v1"
        | "settlement.protection-coverage.settled.v1"
        | "payments.payment-refunded"
      >
    >({{
      "support.support-request.refund-released.v1": async (event) => {{
        // A remedy the seller pays for alone settles no coverage, so its hold waits for
        // the refund Payments derives from the remedy (`refundIdForRemedy`).
        const {{ data }} = event;
        if (data.coverageId) return;

        await db.query(
          `{REMEDY_REFUND_SQL}`,
          [data.supportRequestId, `rfd_${{data.remedyId.replace(/^rmd_/, "")}}`],
        );
        await releaseRefundedSupportHolds(db, {{ supportRequestId: data.supportRequestId, orderId: null }});
      }},
      "settlement.protection-coverage.settled.v1": async (event) => {{
        // The correlated support hold releases only after Settlement's own allocation
        // reconciliation is durable: the ProtectionCoverage aggregate emits this fact
        // after the seller and platform postings are committed (ADR 0022), never
        // merely because Payments reported a refund.
        const {{ data }} = event;

        await recordRefundPosting(db, {{
          postingId: data.coverageId,
          supportRequestId: data.supportRequestId,
          postedAt: data.occurredAt,
        }});
        await releaseRefundedSupportHolds(db, {{ supportRequestId: data.supportRequestId, orderId: null }});
      }},
      "payments.payment-refunded": async (event) => {{
        // The wallet's refund debit does not name its refund, so keep which refund each
        // of its possible debits belongs to. A refund made outside the platform has no
        // id and so releases nothing.
        const {{ data }} = event;
        if (!data.refundId) return;

        for (const orderId of data.orderIds) {{
          await db.query(
            `{REFUND_NAMED_SQL}`,
            [`led_refund_${{data.paymentId}}_${{orderId}}_${{event.streamVersion}}`, orderId, data.refundId],
          );
          await releaseRefundedSupportHolds(db, {{ supportRequestId: null, orderId }});
        }}
      }},
    }}),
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
        let mut expected = vec![Statement {
            sql: RESOLVED_SQL,
            values: vec![s("sup_1"), s(kind), s(keep), s(AT), s("3")],
        }];
        if keep == "true" {
            expected.push(refunded_holds(Some("sup_1"), None));
        }
        assert_eq!(
            resolved(json!({ "resolutionType": kind, "resolvedAt": AT })),
            Ok(expected)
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
fn a_refund_is_named_posted_and_then_ends_its_hold() {
    let posted = |id: &str, request: Option<&str>, at: Option<&str>| Statement {
        sql: REFUND_POSTED_SQL,
        values: vec![s(id), request.map(str::to_owned), at.map(str::to_owned)],
    };
    let named = |id: &str, order: &str| Statement {
        sql: REFUND_NAMED_SQL,
        values: vec![s(id), s(order), s("rfd_1")],
    };
    let refund = |refund: Value, orders: Value| {
        steps(
            REFUNDED,
            json!({ "paymentId": "pay_1", "refundId": refund, "orderIds": orders }),
        )
    };
    assert_eq!(
        refund(json!("rfd_1"), json!(["ord_1", 2])),
        Ok(vec![
            named("led_refund_pay_1_ord_1_3", "ord_1"),
            refunded_holds(None, Some("ord_1")),
            named("led_refund_pay_1_2_3", "2"),
            refunded_holds(None, Some("2")),
        ])
    );
    // A refund made outside the platform has no id, and is not read further.
    for id in [json!(null), json!(""), json!(0), json!(false)] {
        assert_eq!(refund(id, json!(null)), Ok(vec![]));
    }
    assert_eq!(steps(REFUNDED, json!({})), Ok(vec![]));
    assert_eq!(
        refund(json!("rfd_1"), json!(null)),
        Err(Stop::Throw("orderIds"))
    );
    assert_eq!(
        refund(json!("rfd_1"), json!("ab")),
        Err(Stop::Stall("orderIds"))
    );
    assert_eq!(
        refund(json!("rfd_1"), json!([["ord_1"]])),
        Err(Stop::Stall("orderId"))
    );

    let entry = |kind: &str, direction: &str, order: Value| {
        steps(
            LEDGER_ENTRY_POSTED,
            json!({ "ledgerEntryId": "led_1", "kind": kind, "direction": direction, "orderId": order, "postedAt": AT }),
        )
    };
    assert_eq!(
        entry("refund", "debit", json!("ord_1")),
        Ok(vec![
            posted("led_1", None, Some(AT)),
            refunded_holds(None, Some("ord_1"))
        ])
    );
    assert_eq!(
        entry("refund", "debit", json!(null)),
        Ok(vec![
            posted("led_1", None, Some(AT)),
            refunded_holds(None, None)
        ])
    );
    assert_eq!(entry("refund", "credit", json!("ord_1")), Ok(vec![]));
    assert_eq!(entry("adjustment", "debit", json!("ord_1")), Ok(vec![]));

    assert_eq!(
        steps(
            COVERAGE_SETTLED,
            json!({ "coverageId": "cov_1", "supportRequestId": "sup_1", "occurredAt": AT })
        ),
        Ok(vec![
            posted("cov_1", Some("sup_1"), Some(AT)),
            refunded_holds(Some("sup_1"), None)
        ])
    );
}

#[test]
fn a_remedy_the_seller_pays_for_names_its_refund() {
    let released = |remedy: Value, coverage: Value| {
        steps(
            REMEDY_RELEASED,
            json!({ "supportRequestId": "sup_1", "remedyId": remedy, "coverageId": coverage }),
        )
    };
    for (remedy, refund) in [("rmd_rmd_1", "rfd_rmd_1"), ("x_1", "rfd_x_1")] {
        assert_eq!(
            released(json!(remedy), json!(null)),
            Ok(vec![
                Statement {
                    sql: REMEDY_REFUND_SQL,
                    values: vec![s("sup_1"), s(refund)],
                },
                refunded_holds(Some("sup_1"), None),
            ])
        );
    }
    assert_eq!(released(json!(null), json!("cov_1")), Ok(vec![]));
    assert_eq!(
        released(json!(null), json!(null)),
        Err(Stop::Throw("remedyId"))
    );
    assert_eq!(released(json!(1), json!("")), Err(Stop::Throw("remedyId")));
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
            warnings("ord 1", AT),
            warnings("2", AT),
            warnings("ord_3", AT),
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
        Ok(vec![warnings("o", AT)])
    );
    assert_eq!(
        steps(
            FRAUD_WARNING,
            base(json!([null]), json!([{ "orderId": null }]))
        )
        .unwrap()
        .into_iter()
        .filter(|h| h.sql == FRAUD_INSERT_SQL)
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
        Err(Stop::Stall("orderId"))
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
    let won = |mut data: Value| {
        data["orderIds"] = json!([]);
        data["sellerPayouts"] = json!([]);
        steps(DISPUTED, data).unwrap()[0].values[0].clone()
    };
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
    for (message, reason) in [
        (json!("won"), "stripe-dispute-won"),
        (json!("warning_closed"), "stripe-inquiry-closed"),
        (json!(null), "stripe-inquiry-closed"),
    ] {
        assert_eq!(
            steps(
                DISPUTED,
                json!({
                    "providerDisputeId": "dp_1", "disputeLifecycleState": "won", "disputeMessage": message, "disputedAt": AT,
                    "orderIds": ["o"], "buyerAccountId": "b", "sellerPayouts": [{ "orderId": "o", "sellerAccountId": "s" }],
                })
            ),
            Ok(vec![
                hold(
                    "fraud_dp_1_o_s",
                    "o",
                    "b",
                    "s",
                    "stripe-chargeback",
                    "won",
                    AT
                ),
                Statement {
                    sql: RELEASE_CHARGEBACK_SQL,
                    values: vec![s("fraud_dp_1%"), s(AT), s("3"), s(reason)],
                },
                warnings("o", AT),
            ])
        );
    }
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
