use super::*;
use crate::value::{collate, locale_compare};
use std::cmp::Ordering;

const AT: &str = "2026-12-01T00:00:00.000Z";
const LATER: &str = "2026-12-02T00:00:00.000Z";
const ID: &str = "sup_01ARZ3NDEKTSV4RRFFQ69G5FAV";

pub(crate) fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "support.support-request-sup_1".into(),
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
    match plan(&fact(kind, payload)) {
        Ok(Some(Planned::Write(statement))) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

/// A bind the statement parses as jsonb, which keeps no member order.
fn parsed(value: &Option<String>) -> Value {
    serde_json::from_str(value.as_deref().unwrap()).unwrap()
}

/// `value` with `changes` over it; a null change that should be absent is
/// removed by the caller.
pub(crate) fn with(value: &Value, changes: Value) -> Value {
    let mut value = value.clone();
    for (key, change) in changes.as_object().unwrap() {
        value[key] = change.clone();
    }
    value
}

fn without(value: &Value, key: &str) -> Value {
    let mut value = value.clone();
    value.as_object_mut().unwrap().remove(key);
    value
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:platform-operations:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
    assert_eq!(
        REPLAY.subscription,
        format!("platform-operations.{PROJECTION}")
    );
    let mut sorted = EVENT_TYPES.map(String::from).to_vec();
    js::sort(&mut sorted);
    assert_eq!(sorted, EVENT_TYPES.map(String::from).to_vec());
}

#[test]
fn every_statement_names_its_placeholders() {
    for (sql, count) in STATEMENTS {
        let highest = (1..=30).filter(|n| sql.contains(&format!("${n}"))).max();
        assert_eq!(highest, Some(count), "{sql}");
    }
}

fn opened() -> Value {
    json!({
        "supportRequestId": ID,
        "orderId": "ord_1",
        "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s",
        "flowType": "product-damaged",
        "status": "waiting-on-seller",
        "priority": "normal",
        "openedByAccountId": "acc_b",
        "openedByRole": "buyer",
        "openedAt": AT,
        "sellerResponseDueAt": LATER,
        "supportReviewDueAt": null,
        "sellerConditionAttestationDueAt": null,
        "orderReturnContext": [{ "lineItemId": "li_1" }],
        "returnInvestigation": { "status": "open" },
        "checklist": [{ "key": "photo", "satisfied": false }],
    })
}

#[test]
fn an_opened_case_binds_its_members_and_display_reference() {
    let statement = planned(OPENED, opened());
    assert_eq!(statement.sql, OPENED_SQL);
    assert_eq!(
        parsed(&statement.values[13]),
        opened()["orderReturnContext"]
    );
    assert_eq!(
        parsed(&statement.values[14]),
        opened()["returnInvestigation"]
    );
    assert_eq!(parsed(&statement.values[15]), opened()["checklist"]);
    assert_eq!(
        statement.values[..13],
        [
            s(ID),
            s("ord_1"),
            s("acc_b"),
            s("acc_s"),
            s("product-damaged"),
            s("waiting-on-seller"),
            s("normal"),
            s("acc_b"),
            s("buyer"),
            s(AT),
            s(LATER),
            None,
            None,
        ]
    );
    assert_eq!(statement.values[16], s("SUP-Q69G5FAV"));
    // A missing context is an empty one, a falsy investigation NULL, and
    // `JSON.stringify(undefined)` binds NULL.
    let data = without(
        &without(
            &with(&opened(), json!({ "returnInvestigation": 0 })),
            "orderReturnContext",
        ),
        "checklist",
    );
    assert_eq!(planned(OPENED, data).values[13..16], [s("[]"), None, None]);
}

#[test]
fn a_display_reference_needs_a_typed_ulid() {
    for (id, reference) in [
        (ID, "SUP-Q69G5FAV"),
        ("ord_01arz3ndektsv4rrffq69g5fav", "ORD-Q69G5FAV"),
        ("sup_seed_case", "sup_seed_case"),
        ("sup_1", "sup_1"),
        (
            "SUP_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "SUP_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ),
        (
            "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
            "acc_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        ),
        (
            "sup_01ARZ3NDEKTSV4RRFFQ69G5FAI",
            "sup_01ARZ3NDEKTSV4RRFFQ69G5FAI",
        ),
        ("", ""),
    ] {
        assert_eq!(display_reference(id), reference);
    }
    let shared = include_str!("../../../../../../../contracts/primitives/display-reference.ts")
        .replace("\r\n", "\n");
    let own = include_str!("../../display-reference.ts").replace("\r\n", "\n");
    assert_eq!(
        [(shared.len(), fnv(&shared)), (own.len(), fnv(&own))],
        [(4085, 16330614729753511642), (1512, 6308701875704450378)],
        "the display reference changed: revisit the port"
    );
}

#[test]
fn evidence_and_responses_append_and_read_their_own_time() {
    let evidence = json!({ "evidenceId": "ev_1", "submittedAt": LATER });
    let statement = planned(
        EVIDENCE,
        json!({
            "supportRequestId": ID,
            "evidence": evidence,
            "status": "ready-for-support",
            "priority": "urgent",
            "sellerConditionAttestationDueAt": null,
            "returnInvestigation": null,
            "updatedChecklist": [],
        }),
    );
    assert_eq!(statement.sql, EVIDENCE_SQL);
    assert_eq!(parsed(&statement.values[7]), json!([evidence]));
    assert_eq!(
        statement.values[..7],
        [
            s(ID),
            s("ready-for-support"),
            s("urgent"),
            s(LATER),
            None,
            None,
            s("[]"),
        ]
    );
    let response = json!({ "responseId": "re_1", "submittedAt": LATER });
    let recorded = |offer: Value| {
        planned(
            RESPONSE,
            json!({ "supportRequestId": ID, "response": response, "offer": offer, "status": "waiting-on-buyer" }),
        )
    };
    let statement = recorded(Value::Null);
    assert_eq!(statement.sql, RESPONSE_SQL);
    assert_eq!(parsed(&statement.values[3]), json!([response]));
    assert_eq!(statement.values[4], None);
    assert_eq!(statement.values[1..3], [s("waiting-on-buyer"), s(LATER)]);
    let offer = json!({ "offerId": "of_1" });
    assert_eq!(parsed(&recorded(offer.clone()).values[4]), offer);
    // Reading into a missing member throws; into a scalar it finds nothing.
    let missing = json!({ "supportRequestId": ID });
    for kind in [EVIDENCE, RESPONSE, OFFER_ACCEPTED, OFFER_DECLINED, RESOLVED] {
        assert_eq!(
            plan(&fact(kind, missing.clone())),
            Err(Stop::Poison),
            "{kind}"
        );
    }
    let scalar = json!({ "supportRequestId": ID, "evidence": 5 });
    let values = planned(EVIDENCE, scalar).values;
    assert_eq!((&values[3], &values[7]), (&None, &s("[5]")));
}

#[test]
fn a_decided_offer_replaces_its_entry() {
    let offer = json!({ "offerId": "of_1", "decidedAt": LATER, "status": "accepted" });
    let accepted = planned(
        OFFER_ACCEPTED,
        json!({ "supportRequestId": ID, "offer": offer }),
    );
    assert_eq!(accepted.sql, OFFER_ACCEPTED_SQL);
    assert_eq!(accepted.values[..3], [s(ID), s("of_1"), s(LATER)]);
    assert_eq!(parsed(&accepted.values[3]), offer);
    let declined = planned(
        OFFER_DECLINED,
        json!({ "supportRequestId": ID, "offer": offer, "status": "waiting-on-seller" }),
    );
    assert_eq!(declined.sql, OFFER_DECLINED_SQL);
    assert_eq!(
        declined.values[..4],
        [s(ID), s("waiting-on-seller"), s("of_1"), s(LATER)]
    );
    assert_eq!(parsed(&declined.values[4]), offer);
}

#[test]
fn plain_facts_bind_their_members_in_order() {
    let data = json!({
        "supportRequestId": ID,
        "escalatedAt": "t1",
        "escalatedByAccountId": "acc_b",
        "escalatedByRole": "buyer",
        "reason": "r",
        "closedAt": "t2",
        "cancelledAt": "t3",
        "remindedAt": "t4",
        "deliveredAt": "t5",
        "returnRefundReleaseDueAt": "t6",
        "disputedAt": "t7",
        "affectedLineItems": null,
    });
    for (kind, sql, values) in [
        (ESCALATED, ESCALATED_SQL, &["t1", "acc_b", "buyer", "r"][..]),
        (CLOSED, CLOSED_SQL, &["t2"]),
        (CANCELLED, CANCELLED_SQL, &["t3", "r"]),
        (RESPONSE_REMINDER, RESPONSE_REMINDER_SQL, &["t4"]),
        (REVIEW_REMINDER, REVIEW_REMINDER_SQL, &["t4"]),
        (RETURN_DELIVERED, RETURN_DELIVERED_SQL, &["t5", "t6"]),
        (RETURN_DISPUTED, RETURN_DISPUTED_SQL, &["t7"]),
        (RETURN_RELEASED, RETURN_RELEASED_SQL, &[]),
        (AFFECTED, AFFECTED_SQL, &["[]"]),
    ] {
        let expected: Vec<_> = std::iter::once(s(ID))
            .chain(values.iter().map(|v| s(v)))
            .collect();
        let statement = planned(kind, data.clone());
        assert_eq!((statement.sql, statement.values), (sql, expected), "{kind}");
    }
    for (outcome, gate) in [
        (json!("none"), "return-refund-declined"),
        (json!("part"), "return-refund-released"),
        (json!("full"), "return-refund-released"),
        (json!("newer"), "return-refund-released"),
        (json!(["none"]), "return-refund-released"),
        (Value::Null, "return-refund-released"),
    ] {
        let decided = json!({ "supportRequestId": ID, "outcome": outcome });
        let statement = planned(RETURN_DECIDED, decided);
        assert_eq!(statement.sql, RETURN_DECIDED_SQL);
        assert_eq!(statement.values, [s(ID), s(gate)], "{outcome}");
    }
    assert_eq!(
        plan(&fact(COVERAGE_REQUESTED, json!({}))),
        Ok(Some(Planned::Nothing))
    );
}

#[test]
fn binds_follow_node_postgres_and_unported_ones_stall() {
    for (value, bound) in [
        (Value::Null, None),
        (json!("x"), s("x")),
        (json!(true), s("true")),
        (json!(2.5e-7), s("2.5e-7")),
        (json!(1.0), s("1")),
    ] {
        assert_eq!(bind(Some(&value)), Ok(bound));
    }
    assert_eq!(bind(None), Ok(None));
    for value in [json!(["a"]), json!({ "a": 1 })] {
        assert_eq!(bind(Some(&value)), Err(Stop::Coercion));
    }
    let data = json!({ "supportRequestId": ID, "cancelledAt": AT, "reason": ["a"] });
    assert_eq!(plan(&fact(CANCELLED, data)), Err(Stop::Coercion));
    for data in [json!([1]), json!("x"), Value::Null] {
        assert_eq!(plan(&fact(CLOSED, data.clone())), Err(Stop::Data));
        assert_eq!(plan(&fact("support.other.fact", data)), Ok(None));
    }
}

fn resolution() -> Value {
    json!({
        "resolutionType": "refund",
        "summary": "Refunded",
        "resolvedAt": LATER,
        "responsibility": " seller ",
        "evidenceBasis": { "type": "operator-finding", "reference": " ref_1 ", "extra": 1 },
        "responsibilityReasonCode": "product-damaged.seller-inadequate-packaging",
    })
}

fn resolved(resolution: Value, flow: &str) -> Result<Option<Planned>, Stop> {
    let data = json!({ "supportRequestId": ID, "flowType": flow, "resolution": resolution, "autoCloseDueAt": AT });
    plan(&fact(RESOLVED, data))
}

#[test]
fn a_decision_keeps_its_normalized_finding() {
    let Ok(Some(Planned::Write(statement))) = resolved(resolution(), "product-damaged") else {
        panic!()
    };
    assert_eq!(statement.sql, RESOLVED_SQL);
    let kept = with(
        &resolution(),
        json!({
            "responsibility": "seller",
            "evidenceBasis": { "type": "operator-finding", "reference": "ref_1" },
        }),
    );
    assert_eq!(parsed(&statement.values[2]), kept);
    assert_eq!(statement.values[..2], [s(ID), s(LATER)]);
    assert_eq!(statement.values[3..], [s(AT), None]);
    // A decision from before findings gets the undetermined legacy one, and a
    // return for refund opens its gate.
    let legacy = json!({ "resolutionType": "return-for-refund", "resolvedAt": LATER });
    let Ok(Some(Planned::Write(statement))) = resolved(legacy.clone(), "return-request") else {
        panic!()
    };
    assert_eq!(statement.values[4], s("awaiting-return-delivery"));
    assert_eq!(
        parsed(&statement.values[2]),
        with(
            &legacy,
            json!({
                "responsibility": "undetermined",
                "evidenceBasis": { "type": "legacy", "reference": "support-event.pre-responsibility-resolution.v1" },
                "responsibilityReasonCode": "return-request.legacy-resolution-without-responsibility",
            })
        )
    );
}

#[test]
fn a_finding_its_own_rules_refuse_throws() {
    let basis = |kind: &str| json!({ "type": kind, "reference": "r" });
    for changes in [
        json!({ "responsibility": "nobody" }),
        json!({ "responsibility": 5 }),
        json!({ "responsibility": "buyer" }),
        json!({ "evidenceBasis": basis("hearsay") }),
        json!({ "evidenceBasis": basis("insufficient-evidence") }),
        json!({ "evidenceBasis": basis("legacy") }),
        json!({ "evidenceBasis": { "type": "operator-finding", "reference": " " } }),
        json!({ "evidenceBasis": "operator-finding" }),
        json!({ "responsibilityReasonCode": "product-damaged.unknown" }),
        json!({ "responsibilityReasonCode": "missing-products.seller-omitted-products" }),
    ] {
        assert_eq!(
            resolved(with(&resolution(), changes.clone()), "product-damaged"),
            Err(Stop::Poison),
            "{changes}"
        );
    }
    assert_eq!(resolved(resolution(), "other"), Err(Stop::Poison));
    // The shared reasons are undetermined in every flow.
    let silent = with(
        &resolution(),
        json!({
            "responsibility": "undetermined",
            "responsibilityReasonCode": "product-damaged.seller-response-deadline-expired",
        }),
    );
    assert!(resolved(silent, "product-damaged").is_ok());
    // A spread this port does not build.
    assert_eq!(
        resolved(json!("text"), "product-damaged"),
        Err(Stop::Coercion)
    );
}

/// What the page of a resolved case holds before any remedy.
fn page() -> Map<String, Value> {
    let page = json!({
        "status": "resolved",
        "resolution": { "resolutionType": "refund" },
        "remedy": null,
        "remedy_approval": null,
        "deferred_remedy_effect_facts": [],
    });
    page.as_object().unwrap().clone()
}

fn terms() -> Value {
    json!({
        "supportRequestId": ID,
        "remedyId": "rem_1",
        "coverageId": "cov_1",
        "remedy": { "kind": "refund", "amount": "12.00", "currencyCode": "usd" },
        "allocation": { "fundingKind": "platform-funded" },
        "returnDirective": "no-return",
        "refundTrigger": "immediate",
        "policyVersion": "v1",
        "reasonCode": "goodwill",
        "idempotencyKey": "rem_1:authorize",
        "occurredAt": AT,
    })
}

fn workflow() -> Value {
    json!({
        "terms": terms(),
        "proposedAt": AT,
        "reservationStatus": "pending",
        "reservationReasonCode": null,
        "requiredApprovalCount": 2,
        "requiresElevatedApproval": true,
        "approvals": [],
        "status": "reservation-pending",
        "correctionReasonCode": null,
        "auditTrail": [{ "action": "proposal", "correlationId": "rem_1:authorize" }],
    })
}

fn effect(kind: &str, outcome: &str, key: &str, at: &str) -> Value {
    json!({
        "supportRequestId": ID,
        "remedyId": "rem_1",
        "coverageId": "cov_1",
        "fact": {
            "effect": kind,
            "outcome": outcome,
            "sourceFactId": key,
            "idempotencyKey": key,
            "occurredAt": at,
            "reasonCode": format!("{outcome}-reason"),
            "refundId": if kind == "refund-completion" { json!("ref_1") } else { Value::Null },
        },
    })
}

/// The remedy statement's binds, named, with the JSON ones parsed.
#[derive(Debug)]
struct Written {
    remedy: Value,
    deferred: Value,
    presentation: String,
    closure: String,
    blocking: Value,
    next: Option<String>,
    guidance: Value,
    approval: Value,
    updated: Option<String>,
    auto_close: (String, Option<String>),
}

fn write(kind: &str, data: &Value, page: &Map<String, Value>) -> Result<Option<Written>, Stop> {
    let row = fact(kind, data.clone());
    let Planned::Page(id) = plan(&row)?.unwrap() else {
        panic!("{kind}")
    };
    assert_eq!(id, s(ID));
    let Some(statement) = over(&row, page)? else {
        return Ok(None);
    };
    assert_eq!(statement.sql, REMEDY_SQL);
    assert_eq!(statement.values.len(), 12);
    let v = statement.values;
    let or_null = |value: &Option<String>| value.as_ref().map_or(Value::Null, |_| parsed(value));
    assert_eq!(v[0], s(ID));
    Ok(Some(Written {
        remedy: or_null(&v[1]),
        deferred: parsed(&v[2]),
        presentation: v[3].clone().unwrap(),
        closure: v[4].clone().unwrap(),
        blocking: parsed(&v[5]),
        next: v[6].clone(),
        guidance: parsed(&v[7]),
        approval: or_null(&v[8]),
        updated: v[9].clone(),
        auto_close: (v[10].clone().unwrap(), v[11].clone()),
    }))
}

/// Applies a fact that writes and keeps its result as the next page.
fn step(page: &mut Map<String, Value>, kind: &str, data: Value) -> Written {
    let written = write(kind, &data, page).unwrap().unwrap();
    page.insert("remedy".into(), written.remedy.clone());
    page.insert("remedy_approval".into(), written.approval.clone());
    page.insert(
        "deferred_remedy_effect_facts".into(),
        written.deferred.clone(),
    );
    written
}

fn approved(by: &str, permission: &str, at: &str) -> Value {
    json!({
        "supportRequestId": ID,
        "remedyId": "rem_1",
        "approval": {
            "approvedByAccountId": by,
            "permissionUsed": permission,
            "reasonCode": "ok",
            "rationale": "Checked",
            "evidenceReferences": ["ev_1"],
            "idempotencyKey": format!("approve:{by}"),
            "approvedAt": at,
        },
    })
}

#[test]
fn a_remedy_runs_from_proposal_to_completion() {
    let mut page = page();
    let proposed = json!({ "supportRequestId": ID, "workflow": workflow() });
    let w = step(&mut page, REMEDY_PROPOSED, proposed);
    assert_eq!(w.approval, workflow());
    assert_eq!(w.remedy, Value::Null);
    assert_eq!(w.presentation, "decision-made");
    assert_eq!(w.closure, "false");
    assert_eq!(w.blocking, json!(["remedy-approval:reservation-pending"]));
    assert_eq!(w.next, s("await:coverage-reservation"));
    assert_eq!(w.updated, s(AT));
    assert_eq!(w.auto_close, ("true".into(), None));

    let reserved = effect("coverage-reservation", "satisfied", "k_cov", AT);
    let w = step(&mut page, EFFECT_RECORDED, reserved.clone());
    assert_eq!(w.approval["status"], json!("approval-pending"));
    assert_eq!(w.approval["reservationStatus"], json!("reserved"));
    assert_eq!(
        w.approval["auditTrail"][1],
        json!({
            "action": "reservation-reserved",
            "actorType": "system",
            "actorAccountId": null,
            "permissionUsed": null,
            "reasonCode": "satisfied-reason",
            "rationale": null,
            "evidenceReferences": [],
            "occurredAt": AT,
            "correlationId": "k_cov",
        })
    );
    assert_eq!(w.deferred, json!([reserved]));
    assert_eq!(w.next, s("approve:remedy"));
    assert_eq!(w.auto_close, ("false".into(), None));
    // The same fact again is neither deferred nor audited twice.
    let again = step(&mut page, EFFECT_RECORDED, reserved);
    assert_eq!(
        (&again.deferred, &again.approval),
        (&w.deferred, &w.approval)
    );

    // Two approvals, one of them elevated.
    let w = step(
        &mut page,
        REMEDY_APPROVED,
        approved("acc_1", "support.remedies.approve", AT),
    );
    assert_eq!(w.approval["status"], json!("approval-pending"));
    let w = step(
        &mut page,
        REMEDY_APPROVED,
        approved("acc_2", "support.remedies.approve", AT),
    );
    assert_eq!(w.approval["status"], json!("approval-pending"));
    let elevated = "support.remedies.approve-elevated";
    let w = step(
        &mut page,
        REMEDY_APPROVED,
        approved("acc_3", elevated, LATER),
    );
    assert_eq!(w.approval["status"], json!("approved"));
    assert_eq!(w.approval["approvals"].as_array().unwrap().len(), 3);
    assert_eq!(
        w.approval["auditTrail"][4],
        json!({
            "action": "approval",
            "actorType": "human",
            "actorAccountId": "acc_3",
            "permissionUsed": elevated,
            "reasonCode": "ok",
            "rationale": "Checked",
            "evidenceReferences": ["ev_1"],
            "occurredAt": LATER,
            "correlationId": "approve:acc_3",
        })
    );

    // Authorization takes up the deferred reservation.
    let w = step(&mut page, REMEDY_AUTHORIZED, terms());
    assert_eq!(w.approval["status"], json!("authorized"));
    assert_eq!(w.presentation, "remedy-in-progress");
    assert_eq!(
        w.blocking,
        json!([
            "refund-completion:pending",
            "settlement-reconciliation:pending"
        ])
    );
    assert_eq!(w.next, s("await:refund-completion"));
    assert_eq!(w.remedy["authorizationReasonCode"], json!("goodwill"));
    assert_eq!(w.remedy["effects"][0]["status"], json!("satisfied"));
    assert_eq!(w.auto_close, ("true".into(), None));

    // A failed refund asks for a retry, then for a repair, then settles.
    let w = step(
        &mut page,
        EFFECT_RECORDED,
        effect("refund-completion", "failed-retryable", "k_r1", AT),
    );
    assert_eq!(w.presentation, "action-required");
    assert_eq!(w.next, s("retry:refund-completion"));
    assert_eq!(
        w.guidance,
        json!(["retry:refund-completion:failed-retryable-reason"])
    );
    let retry = json!({
        "supportRequestId": ID,
        "remedyId": "rem_1",
        "requestedByAccountId": "acc_1",
        "permissionUsed": "p",
        "reasonCode": "again",
        "rationale": null,
        "evidenceReferences": ["not-kept"],
        "idempotencyKey": "retry_1",
        "requestedAt": LATER,
    });
    let w = step(&mut page, RETRY_REQUESTED, retry.clone());
    let entry = w.approval["auditTrail"].as_array().unwrap().last().unwrap();
    assert_eq!(
        (&entry["action"], &entry["evidenceReferences"]),
        (&json!("retry-requested"), &json!([]))
    );
    assert_eq!(w.approval["status"], json!("authorized"));
    let w = step(
        &mut page,
        EFFECT_RECORDED,
        effect("refund-completion", "failed-terminal", "k_r2", LATER),
    );
    assert_eq!(w.next, s("repair-or-authorized-override:refund-completion"));
    assert_eq!(
        w.guidance,
        json!(["repair:refund-completion:failed-terminal-reason"])
    );
    // An earlier fact sorts before the latest one and changes no status.
    let w = step(
        &mut page,
        EFFECT_RECORDED,
        effect("refund-completion", "satisfied", "k_r0", AT),
    );
    let refund = &w.remedy["effects"][1];
    let keys: Vec<_> = refund["facts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["idempotencyKey"].as_str().unwrap())
        .collect();
    assert_eq!(keys, ["k_r0", "k_r1", "k_r2"]);
    assert_eq!(refund["status"], json!("failed-terminal"));
    assert_eq!(w.remedy["refundId"], json!("ref_1"));

    let waiver = |effect: &str| {
        json!({
            "supportRequestId": ID,
            "remedyId": "rem_1",
            "effect": effect,
            "waiver": {
                "idempotencyKey": format!("waive:{effect}"),
                "actorAccountId": "acc_9",
                "permissionUsed": "p",
                "reasonCode": "waived",
                "rationale": "No longer needed",
                "evidenceReferences": ["ev_2"],
                "waivedAt": LATER,
            },
        })
    };
    let w = step(&mut page, EFFECT_WAIVED, waiver("refund-completion"));
    assert_eq!(w.remedy["effects"][1]["status"], json!("waived"));
    assert_eq!(w.presentation, "remedy-in-progress");
    let entry = w.approval["auditTrail"].as_array().unwrap().last().unwrap();
    assert_eq!(entry["action"], json!("effect-waived"));

    let released = json!({ "supportRequestId": ID, "remedyId": "rem_1", "occurredAt": LATER });
    let w = step(&mut page, REFUND_RELEASED, released);
    assert_eq!(w.remedy["refundReleasedAt"], json!(LATER));
    let completed = json!({ "supportRequestId": ID, "remedyId": "rem_1", "completedAt": LATER, "refundId": null });
    let w = step(&mut page, REMEDY_COMPLETED, completed);
    assert_eq!(w.presentation, "remedy-completed");
    assert_eq!((w.closure.as_str(), w.next), ("true", None));
    assert_eq!(w.blocking, json!([]));
    assert_eq!(w.remedy["refundId"], Value::Null);
    assert_eq!(w.auto_close, ("true".into(), s("2026-12-09T00:00:00.000Z")));

    // A correction moves an authorized workflow back, once.
    let w = step(
        &mut page,
        CORRECTION_REQUESTED,
        with(&retry, json!({ "idempotencyKey": "fix_1" })),
    );
    assert_eq!(w.approval["status"], json!("correction-requested"));
    assert_eq!(w.approval["correctionReasonCode"], json!("again"));
    let entry = w.approval["auditTrail"].as_array().unwrap().last().unwrap();
    assert_eq!(entry["evidenceReferences"], json!(["not-kept"]));
    assert_eq!(w.next, s("escalate:correction"));
    // A late reservation is recorded and does not reopen the workflow.
    let late = effect("coverage-reservation", "failed-terminal", "k_late", LATER);
    let w = step(&mut page, EFFECT_RECORDED, late);
    assert_eq!(w.approval["status"], json!("correction-requested"));
    assert_eq!(w.approval["reservationStatus"], json!("rejected"));
}

#[test]
fn a_proposal_takes_up_the_reservations_deferred_for_it() {
    let mut page = page();
    step(
        &mut page,
        EFFECT_RECORDED,
        effect("coverage-reservation", "failed-terminal", "k_1", AT),
    );
    step(
        &mut page,
        EFFECT_RECORDED,
        with(
            &effect("coverage-reservation", "satisfied", "k_2", AT),
            json!({ "coverageId": null }),
        ),
    );
    let proposed = json!({ "supportRequestId": ID, "workflow": workflow() });
    let w = step(&mut page, REMEDY_PROPOSED, proposed);
    // The one without the coverage is the authorization's, not the proposal's.
    assert_eq!(w.approval["status"], json!("reservation-rejected"));
    assert_eq!(w.next, s("correction:coverage-reservation"));
    let w = step(&mut page, REMEDY_AUTHORIZED, terms());
    assert_eq!(w.remedy["effects"][0]["facts"].as_array().unwrap().len(), 2);
    assert_eq!(w.remedy["effects"][0]["status"], json!("satisfied"));
}

#[test]
fn each_remedy_needs_the_effects_its_terms_name() {
    for (funding, directive, trigger, effects) in [
        (
            "seller-funded",
            "no-return",
            "immediate",
            &["refund-completion", "settlement-reconciliation"][..],
        ),
        (
            "shared",
            "return-to-seller",
            "carrier-accepted",
            &[
                "coverage-reservation",
                "return-label-available",
                "carrier-accepted",
                "refund-completion",
                "settlement-reconciliation",
            ],
        ),
        (
            "seller-funded",
            "return-to-seller",
            "delivered",
            &[
                "return-label-available",
                "return-delivered",
                "refund-completion",
                "settlement-reconciliation",
            ],
        ),
        (
            "seller-funded",
            "return-to-platform",
            "operator-release",
            &[
                "return-label-available",
                "facility-intake",
                "operator-release",
                "refund-completion",
                "settlement-reconciliation",
            ],
        ),
    ] {
        let data = with(
            &terms(),
            json!({
                "allocation": { "fundingKind": funding },
                "returnDirective": directive,
                "refundTrigger": trigger,
            }),
        );
        let written = write(REMEDY_AUTHORIZED, &data, &page()).unwrap().unwrap();
        let names: Vec<_> = written.remedy["effects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["effect"].as_str().unwrap())
            .collect();
        assert_eq!(names, effects);
    }
}

#[test]
fn a_fact_of_another_remedy_writes_nothing_or_is_deferred() {
    let mut page = page();
    let other = json!({ "supportRequestId": ID, "remedyId": "rem_2" });
    for kind in [
        REMEDY_APPROVED,
        RETRY_REQUESTED,
        CORRECTION_REQUESTED,
        EFFECT_WAIVED,
        REFUND_RELEASED,
        REMEDY_COMPLETED,
    ] {
        assert!(write(kind, &other, &page).unwrap().is_none(), "{kind}");
    }
    step(&mut page, REMEDY_AUTHORIZED, terms());
    page.insert("remedy_approval".into(), workflow());
    for kind in [
        REMEDY_APPROVED,
        RETRY_REQUESTED,
        CORRECTION_REQUESTED,
        EFFECT_WAIVED,
        REFUND_RELEASED,
        REMEDY_COMPLETED,
    ] {
        assert!(write(kind, &other, &page).unwrap().is_none(), "{kind}");
    }
    let fact = with(
        &effect("refund-completion", "satisfied", "k_1", AT),
        json!({ "remedyId": "rem_2" }),
    );
    let before = page["remedy"].clone();
    let w = step(&mut page, EFFECT_RECORDED, fact.clone());
    assert_eq!((w.remedy, w.deferred), (before, json!([fact])));
    assert_eq!(w.approval, workflow());
}

#[test]
fn the_page_status_and_decision_set_the_presentation() {
    let mut page = page();
    page.insert("resolution".into(), Value::Null);
    page.insert("status".into(), json!("ready-for-support"));
    let deferred = effect("refund-completion", "satisfied", "k_1", AT);
    let w = write(EFFECT_RECORDED, &deferred, &page).unwrap().unwrap();
    assert_eq!(
        (w.presentation.as_str(), w.closure.as_str()),
        ("decision-pending", "false")
    );
    page.insert("status".into(), json!("closed"));
    let w = write(EFFECT_RECORDED, &deferred, &page).unwrap().unwrap();
    assert_eq!(w.presentation, "closed");
    // A resolved case with neither remedy nor approval stays closable.
    let w = write(EFFECT_RECORDED, &deferred, &self::page())
        .unwrap()
        .unwrap();
    assert_eq!(
        (w.presentation.as_str(), w.closure.as_str()),
        ("decision-made", "true")
    );
}

fn completed(at: Value) -> Result<Option<Written>, Stop> {
    let mut page = page();
    step(&mut page, REMEDY_AUTHORIZED, terms());
    let mut data = json!({ "supportRequestId": ID, "remedyId": "rem_1", "completedAt": at });
    if at == json!("absent") {
        data = without(&data, "completedAt");
    }
    write(REMEDY_COMPLETED, &data, &page)
}

#[test]
fn the_auto_close_window_is_seven_days_in_utc() {
    for (at, due) in [
        (
            json!("2026-12-28T10:20:30.400Z"),
            "2027-01-04T10:20:30.400Z",
        ),
        (json!("2028-02-25T23:30:00Z"), "2028-03-03T23:30:00.000Z"),
        (Value::Null, "1970-01-08T00:00:00.000Z"),
    ] {
        let written = completed(at.clone()).unwrap().unwrap();
        assert_eq!(written.auto_close, ("true".into(), s(due)), "{at}");
    }
    assert_eq!(completed(json!("absent")).unwrap_err(), Stop::Poison);
    assert_eq!(completed(json!(5)).unwrap_err(), Stop::Time);
}

#[test]
fn malformed_remedies_throw_or_stall() {
    let mut page = page();
    page.insert("remedy_approval".into(), json!({ "status": "approved" }));
    // Reading into the terms the workflow does not have throws.
    assert_eq!(
        write(REMEDY_APPROVED, &approved("a", "p", AT), &page).unwrap_err(),
        Stop::Poison
    );
    let proposal = json!({ "supportRequestId": ID });
    assert_eq!(
        write(REMEDY_PROPOSED, &proposal, &self::page()).unwrap_err(),
        Stop::Poison
    );
    let bare = without(&terms(), "allocation");
    assert_eq!(
        write(REMEDY_AUTHORIZED, &bare, &self::page()).unwrap_err(),
        Stop::Poison
    );
    // A tie beyond ASCII and a time that is not text are the engine's own.
    let mut page = self::page();
    step(&mut page, REMEDY_AUTHORIZED, terms());
    step(
        &mut page,
        EFFECT_RECORDED,
        effect("refund-completion", "satisfied", "k_1", AT),
    );
    let tied = effect("refund-completion", "satisfied", "k_\u{e9}", AT);
    assert_eq!(
        write(EFFECT_RECORDED, &tied, &page).unwrap_err(),
        Stop::Collation
    );
    let mut untimed = effect("refund-completion", "satisfied", "k_2", AT);
    untimed["fact"]["occurredAt"] = json!(5);
    assert_eq!(
        write(EFFECT_RECORDED, &untimed, &page).unwrap_err(),
        Stop::Order
    );
}

/// Every pair of these, in the order Node's default `localeCompare` sorts
/// them: the printable ASCII characters, then words.
#[test]
fn text_compares_as_node_does() {
    let singles = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789aAbBcCdDeEfFgGhHiIjJkKlLmMnNoOpPqQrRsStTuUvVwWxXyYzZ";
    assert_eq!(singles.len(), 95);
    let singles: Vec<String> = singles.chars().map(String::from).collect();
    let words = [
        "",
        "_z",
        "~z",
        "$z",
        "0",
        "10",
        "2026-12-01",
        "2026-12-01T00:00:00.000Z",
        "2026-12-01T00:00:00Z",
        "2026-12-01T10:00:00+02:00",
        "9",
        "a",
        "A",
        "a b",
        "a_b",
        "a-b",
        "aa",
        "aA",
        "ab",
        "aB",
        "Ab",
        "AB",
        "b",
        "B",
        "ba",
        "Ba",
        "evt_01j",
        "evt_01J",
        "fact",
        "faCt",
        "fAct",
        "Fact",
        "fact 1",
        "fact_1",
        "Fact_1",
        "FACT_1",
        "fact_10",
        "fact_2",
        "fact-1",
        "fact:1",
        "fact.1",
        "fact1",
        "resume",
        "RESUME-2",
        "z",
        "Z",
    ]
    .map(String::from);
    for sorted in [&singles[..], &words[..]] {
        for (i, left) in sorted.iter().enumerate() {
            for (j, right) in sorted.iter().enumerate() {
                assert_eq!(collate(left, right), Some(i.cmp(&j)), "{left:?} {right:?}");
            }
        }
    }
    assert_eq!(collate("\u{e9}", "\u{e9}"), Some(Ordering::Equal));
    assert_eq!(collate("\u{e9}", "e"), None);
    let (text, number) = (json!("a"), json!(5));
    for (left, right, stop) in [
        (&text, &number, Stop::Order),
        (&number, &text, Stop::Order),
        (&number, &number, Stop::Poison),
    ] {
        assert_eq!(locale_compare(Some(left), Some(right)), Err(stop));
    }
}

/// The services wrap this projection's handlers, and no other of the support
/// runtime's, for the Operations Attention queue: after each handled fact, a
/// summary patch naming only the source on the queue's one topic, which the
/// topic policy admits alone.
#[test]
fn every_fact_invalidates_the_operations_attention_queue() {
    assert_eq!(
        invalidation(),
        json!({
            "kind": "projection.patch",
            "context": "platform-operations",
            "projection": "support-request-projection",
            "topics": ["platform-operations:admin:operations-attention"],
            "changes": [{
                "op": "summary",
                "entity": "platformOperations.operationsAttention",
                "id": "support-request-deadline",
                "value": { "source": "support-request-deadline" },
            }],
        })
    );
    assert!(attention_topic(ATTENTION_TOPIC));
    for other in [
        "platform-operations:admin:other",
        "catalog:admin:blueprints",
        "",
    ] {
        assert!(!attention_topic(other), "{other}");
    }
    let wrapper =
        include_str!("../../../../../support/runtime-support/operations-attention-realtime.ts")
            .replace("\r\n", "\n");
    let invalidating =
        include_str!("../../../../operations-attention-queue/api/realtime-invalidation.ts")
            .replace("\r\n", "\n");
    let topics = include_str!("../../../../operations-attention-queue/api/realtime-topics.ts");
    assert!(topics.contains(&format!(
        "export const OPERATIONS_ATTENTION_REALTIME_TOPIC = \"{ATTENTION_TOPIC}\";"
    )));
    assert!(topics.contains(
        "match: (topic) => (topic === OPERATIONS_ATTENTION_REALTIME_TOPIC ? { family: \"admin\" } : null),"
    ));
    assert!(wrapper.contains(&format!(
        "export const SUPPORT_REQUEST_QUEUE_PROJECTION = \"{PROJECTION}\";"
    )));
    let services =
        include_str!("../../../../../support/runtime-support/services.ts").replace("\r\n", "\n");
    assert!(services.contains(
        r#"      ...publishOperationsAttentionChanges(
        supportRequests.projectors,
        db,
        "support-request-deadline",
        (set) => set.projectionName === SUPPORT_REQUEST_QUEUE_PROJECTION,
      ),"#
    ));
    assert_eq!(
        [
            (wrapper.len(), fnv(&wrapper)),
            (invalidating.len(), fnv(&invalidating))
        ],
        [(1979, 3914324659420965515), (2522, 4024470590305650577)],
        "the attention invalidation changed: revisit the port"
    );
}

/// The replay is the incumbent subscription as Platform Operations' worker
/// graph contract records it.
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

/// Platform Operations declares a replay-only group over the one page, with no
/// revision or manifest subscription of its own, read from itself. The handler
/// set is the support runtime's own, over the context's pool.
#[test]
fn the_context_declares_the_replay_only_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("optionalSourceContextNames").is_none());
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert!(
        context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "support-request-projection",
        handlers: buildSupportRequestProjectionHandlers(deps.db),
        // Support events keep their durable support. stream prefix, so the
        // platform-operations default (`platform-operations.`) must not apply.
        streamPrefixes: ["support."],
      }),"#
    ));
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
pub(crate) fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every statement is the incumbent's text. The whole handler file is pinned
/// too, so a change to any statement or bind fails until the port is
/// revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    for (sql, _) in STATEMENTS {
        assert!(projection.contains(&format!("`{sql}`,\n")), "{sql}");
    }
    assert_eq!(
        (projection.len(), fnv(&projection)),
        (25396, 13473886152429357622),
        "projection.ts changed: revisit the port"
    );
}

/// A top-level function or constant of a source, whole.
pub(crate) fn section<'a>(source: &'a str, name: &str) -> &'a str {
    let (at, end) = [("function", "\n}\n"), ("const", ";\n")]
        .into_iter()
        .find_map(|(kind, end)| {
            let start = [" ", "(", ":", "<"].into_iter().find_map(|after| {
                source
                    .find(&format!("\n{kind} {name}{after}"))
                    .or_else(|| source.find(&format!("\nexport {kind} {name}{after}")))
            })?;
            Some((start + 1, end))
        })
        .unwrap_or_else(|| panic!("{name}"));
    let length = source[at..].find(end).unwrap();
    &source[at..at + length + end.len()]
}

/// The domain functions the projection applies to a page, by name.
#[test]
fn the_domain_rules_are_the_incumbent_text() {
    let responsibility = include_str!("../../../domain/responsibility.ts").replace("\r\n", "\n");
    let remedy = include_str!("../../../domain/remedy.ts").replace("\r\n", "\n");
    let approval = include_str!("../../../domain/remedy-approval.ts").replace("\r\n", "\n");
    let common = include_str!("../../../domain/common.ts").replace("\r\n", "\n");
    let used = |source: &str, names: &[&str]| {
        let text: String = names.iter().map(|name| section(source, name)).collect();
        (text.len(), fnv(&text))
    };
    assert_eq!(
        [
            (responsibility.len(), fnv(&responsibility)),
            used(
                &remedy,
                &[
                    "remedyEffectKinds",
                    "requiredEffectKinds",
                    "effectStatus",
                    "executionStatus",
                    "latestRefundId",
                    "createRemedyExecution",
                    "applyRemedyEffectFact",
                    "applyRemedyEffectWaiver",
                    "remedyClosureBlockingReasons",
                    "remedyCasePresentation",
                    "remedyNextAction",
                ]
            ),
            used(
                &approval,
                &[
                    "auditEntry",
                    "reservationDrivenStatuses",
                    "applyRemedyReservationFact",
                    "applyRemedyApproval",
                    "markRemedyWorkflowAuthorized",
                    "applyRemedyRetryRequest",
                    "applyRemedyCorrectionRequest",
                    "applyRemedyWaiverAudit",
                ]
            ),
            used(&common, &["assert", "normalizeRequiredText"]),
        ],
        [
            (10317, 1368115213485570666),
            (6135, 70782913742122624),
            (5889, 9830742356001136300),
            (330, 6135577906378168848),
        ],
        "a rule the projection applies changed: revisit the port"
    );
}
