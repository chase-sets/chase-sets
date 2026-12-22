use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 1,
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

fn step(kind: &str, data: Value) -> Step {
    plan(&fact(kind, data)).unwrap()
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Run(Statement { sql, values })
}

fn hold(fields: Value) -> Value {
    let mut base = json!({
        "factSchemaVersion": 1,
        "accountId": "acc_1",
        "reason": "Manual review",
        "source": "operator",
        "sourceReference": null,
    });
    for (k, v) in fields.as_object().unwrap() {
        if v == &json!("<absent>") {
            base.as_object_mut().unwrap().remove(k);
        } else {
            base[k] = v.clone();
        }
    }
    base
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

/// The replays are the incumbent subscriptions as Payments' worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (SETTLEMENT, &SETTLEMENT_EVENT_TYPES[..], SETTLEMENT_ORDER),
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:payments.{PROJECTION}")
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
    const { assert!(SETTLEMENT_ORDER < PAYMENTS_ORDER) };
}

/// Payments declares a truncating group over the one table, not required
/// during bootstrap and at the runner's revision, and registers each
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
        panic!("one account risk source group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([SETTLEMENT.source, PAYMENTS.source])
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert_eq!(group["projectionRevision"], json!(SETTLEMENT.revision));
    assert_eq!(PAYMENTS.revision, SETTLEMENT.revision);
    assert_eq!(group["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 2);
    for (s, replay, events) in [
        (subscriptions[0], SETTLEMENT, &SETTLEMENT_EVENT_TYPES[..]),
        (subscriptions[1], PAYMENTS, &PAYMENTS_EVENT_TYPES[..]),
    ] {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(events));
        assert!(s.get("sourceContextMount").is_none());
        assert!(s.get("streamPrefixes").is_none());
        assert!(s.get("filterToEventTypes").is_none());
    }
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"settlement.payments-account-risk-source-projection\": () =>\n          buildPaymentsSettlementAccountRiskSourceProjectionHandlers(services.db),\n        \"payments.payments-account-risk-source-projection\": () =>\n          buildPaymentsPaymentsAccountRiskSourceProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../account-risk-source-projection.ts");
    assert_eq!(
        source.trim_end_matches('\n'),
        format!(
            r#"import {{
  normalizePayoutReviewHoldPayload,
  payoutReviewHoldFactTypes,
}} from "@chase-sets/event-core/payout-review-hold-facts";
import type {{ ProjectorHandlerMap }} from "@chase-sets/event-core/projector";
import type {{ PgQueryable }} from "@chase-sets/event-core-postgres";

async function updatePayoutReviewHold(
  db: PgQueryable,
  params: Readonly<{{ accountId: string; active: boolean; updatedAt: string }}>,
) {{
  await db.query(
    `{HOLD_SQL}`,
    [params.accountId, params.active, params.updatedAt],
  );
}}

export function buildPaymentsSettlementAccountRiskSourceProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{
  const update =
    (active: boolean): NonNullable<ProjectorHandlerMap[string]> =>
    async (event) => {{
      const {{ accountId }} = normalizePayoutReviewHoldPayload(event.data);
      await updatePayoutReviewHold(db, {{ accountId, active, updatedAt: event.timing.recordedAt }});
    }};
  return {{
    [payoutReviewHoldFactTypes.placed]: update(true),
    [payoutReviewHoldFactTypes.released]: update(false),
  }};
}}

export function buildPaymentsPaymentsAccountRiskSourceProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{
  return {{
    "payments.payment-fraud-warning-received": async (event) => {{
      const data = event.data as {{ buyerAccountId: string; receivedAt: string }};
      await db.query(
        `{WARNING_SQL}`,
        [data.buyerAccountId, data.receivedAt],
      );
    }},
    "payments.payment-fraud-review-opened": async (event) => {{
      const data = event.data as {{ buyerAccountId: string; openedAt: string }};
      await db.query(
        `{OPENED_SQL}`,
        [data.buyerAccountId, data.openedAt],
      );
    }},
    "payments.payment-fraud-review-closed": async (event) => {{
      const data = event.data as {{ buyerAccountId: string; outcome: string | null; closedAt: string }};
      await db.query(
        `{CLOSED_SQL}`,
        [data.buyerAccountId, data.outcome !== "approved", data.closedAt],
      );
    }},
  }};
}}"#
        )
    );
}

/// Settlement's hold facts are read through the shared normalizer, which
/// throws before any write on a payload it refuses.
#[test]
fn the_hold_normalizer_is_the_incumbent_text() {
    let source =
        include_str!("../../../../../../../../contracts/event-core/payout-review-hold-facts.ts");
    let start = source
        .find("export function normalizePayoutReviewHoldPayload")
        .unwrap();
    assert_eq!(
        source[start..].trim_end_matches('\n'),
        r#"export function normalizePayoutReviewHoldPayload(input: unknown): PayoutReviewHoldPayload {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Payout review hold payload is required.");
  const value = input as Record<string, unknown>;
  const accountId = typeof value.accountId === "string" ? value.accountId.trim() : "";
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  const source = value.source;
  const sourceReference =
    value.sourceReference === null || value.sourceReference === undefined
      ? null
      : typeof value.sourceReference === "string"
        ? value.sourceReference.trim()
        : "";
  if (!accountId) throw new Error("Payout review hold accountId is required.");
  if (reason.length < 1 || reason.length > 500) throw new Error("Payout review hold reason must be 1–500 characters.");
  if (source !== "operator" && source !== "risk-alert" && source !== "badge-migration")
    throw new Error("Payout review hold source is invalid.");
  if (sourceReference === "") throw new Error("Payout review hold sourceReference is invalid.");
  return { factSchemaVersion: 1, accountId: accountId as AccountId, reason, source, sourceReference };
}"#
    );
}

#[test]
fn holds_upsert_the_trimmed_account_at_the_recorded_time() {
    let placed = run(HOLD_SQL, vec![s("acc_1"), s("true"), s(AT)]);
    assert_eq!(step(HOLD_PLACED, hold(json!({}))), placed);
    assert_eq!(
        step(
            HOLD_RELEASED,
            hold(json!({ "accountId": " \u{feff}acc_1\t" }))
        ),
        run(HOLD_SQL, vec![s("acc_1"), s("false"), s(AT)])
    );
    for ok in [
        json!({ "source": "risk-alert", "sourceReference": " ref_1 " }),
        json!({ "source": "badge-migration", "sourceReference": "<absent>" }),
        json!({ "reason": "x".repeat(500) }),
        json!({ "reason": "\u{1F600}".repeat(250) }),
        json!({ "factSchemaVersion": 7, "extra": [1] }),
    ] {
        assert_eq!(step(HOLD_PLACED, hold(ok.clone())), placed, "{ok}");
    }
}

#[test]
fn a_refused_hold_throws_in_the_normalizers_order() {
    for (fields, check) in [
        (json!({ "accountId": "  " }), "accountId"),
        (json!({ "accountId": 7, "reason": "" }), "accountId"),
        (json!({ "accountId": "<absent>" }), "accountId"),
        (json!({ "reason": " \n " }), "reason"),
        (json!({ "reason": "x".repeat(501) }), "reason"),
        (
            json!({ "reason": "\u{1F600}".repeat(251), "source": "x" }),
            "reason",
        ),
        (json!({ "reason": 5 }), "reason"),
        (
            json!({ "source": "Operator", "sourceReference": "" }),
            "source",
        ),
        (json!({ "source": null }), "source"),
        (json!({ "sourceReference": "  " }), "sourceReference"),
        (json!({ "sourceReference": 3 }), "sourceReference"),
        (json!({ "sourceReference": false }), "sourceReference"),
    ] {
        assert_eq!(
            step(HOLD_RELEASED, hold(fields.clone())),
            Step::Throw(check),
            "{fields}"
        );
    }
}

#[test]
fn fraud_facts_bind_their_members() {
    assert_eq!(
        step(
            FRAUD_WARNING,
            json!({ "buyerAccountId": "acc_1", "receivedAt": AT, "orderId": "o" })
        ),
        run(WARNING_SQL, vec![s("acc_1"), s(AT)])
    );
    assert_eq!(
        step(
            REVIEW_OPENED,
            json!({ "buyerAccountId": 12, "openedAt": null })
        ),
        run(OPENED_SQL, vec![s("12"), None])
    );
    assert_eq!(
        step(REVIEW_OPENED, json!({ "buyerAccountId": true })),
        run(OPENED_SQL, vec![s("true"), None])
    );
    assert_eq!(
        step(
            REVIEW_CLOSED,
            json!({ "buyerAccountId": "acc_1", "outcome": "approved", "closedAt": AT })
        ),
        run(CLOSED_SQL, vec![s("acc_1"), s("false"), s(AT)])
    );
    for outcome in [
        json!("declined"),
        json!("Approved"),
        json!(null),
        json!(["approved"]),
    ] {
        assert_eq!(
            step(
                REVIEW_CLOSED,
                json!({ "buyerAccountId": "acc_1", "outcome": outcome, "closedAt": AT })
            ),
            run(CLOSED_SQL, vec![s("acc_1"), s("true"), s(AT)])
        );
    }
    assert_eq!(
        step(REVIEW_CLOSED, json!({ "buyerAccountId": "acc_1" })),
        run(CLOSED_SQL, vec![s("acc_1"), s("true"), None])
    );
}

#[test]
fn an_unrendered_member_stalls() {
    assert_eq!(
        step(
            FRAUD_WARNING,
            json!({ "buyerAccountId": ["acc_1"], "receivedAt": AT })
        ),
        Step::Stall("buyerAccountId")
    );
    assert_eq!(
        step(
            REVIEW_CLOSED,
            json!({ "buyerAccountId": "acc_1", "closedAt": {} })
        ),
        Step::Stall("closedAt")
    );
}

#[test]
fn a_non_object_payload_stalls() {
    for payload in [json!(null), json!("acc_1"), json!(3), json!([])] {
        for kind in [HOLD_PLACED, FRAUD_WARNING, REVIEW_CLOSED] {
            assert_eq!(step(kind, payload.clone()), Step::Stall("payload"));
        }
    }
}

#[test]
fn other_types_pass_by() {
    assert_eq!(plan(&fact("payments.payment-created", json!({}))), None);
}
