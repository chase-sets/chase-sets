use super::*;
use crate::tests::{fact, fnv, section, with};

const ID: &str = "sup_1";
const OPEN: &str = "2026-12-01T00:00:00.000Z";
const DUE: &str = "2026-12-03T00:00:00.000Z";
const NOW: &str = "2026-12-10T08:30:00.000Z";
const WEEK_ON: &str = "2026-12-17T08:30:00.000Z";

/// Without a basis, as every step but a silent seller's refund is decided.
fn decide(history: &[Fact], step: &Step, now: &str) -> Result<Option<Event>, Stop> {
    super::decide(history, step, None, now)
}

fn opened(changes: Value) -> Fact {
    let case = json!({
        "supportRequestId": ID,
        "orderId": "ord_1",
        "orderTotalAmount": "80.00",
        "buyerAccountId": "acc_b",
        "sellerAccountId": "acc_s",
        "flowType": "product-damaged",
        "status": "waiting-on-seller",
        "openedAt": OPEN,
        "sellerResponseDueAt": DUE,
        "supportReviewDueAt": null,
        "checklist": [],
    });
    fact(OPENED, with(&case, changes))
}

fn moved(status: &str) -> Fact {
    fact(RESPONSE, json!({ "status": status }))
}

fn lines(lines: Value) -> Fact {
    fact(AFFECTED, json!({ "affectedLineItems": lines }))
}

fn decision(kind: &str) -> Fact {
    let resolution = json!({ "resolutionType": kind, "summary": "Done", "resolvedAt": DUE });
    let data = json!({ "flowType": "return-request", "resolution": resolution });
    fact(RESOLVED, data)
}

fn silent(flow: &str) -> Step {
    Step::Silence {
        flow: flow.into(),
        hours: 48,
        order: "ord_1".into(),
    }
}

fn one(history: &[Fact], step: &Step) -> Event {
    decide(history, step, NOW).unwrap().unwrap()
}

fn escalation(reason: &str) -> Event {
    let data = json!({
        "supportRequestId": ID,
        "escalatedAt": NOW,
        "reason": reason,
        "escalatedByAccountId": null,
        "escalatedByRole": null,
    });
    (ESCALATED, data)
}

const UNSAFE: &str =
    "Support deadline reached; the default resolution could not be safely applied automatically.";

/// The part of a source from `start`, which it has once, to the next `end`.
fn part<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
    assert_eq!(source.matches(start).count(), 1, "{start}");
    let at = source.find(start).unwrap();
    let length = source[at + start.len()..].find(end).unwrap();
    &source[at..at + start.len() + length]
}

#[test]
fn the_flows_are_the_catalogs() {
    let catalog = include_str!("../../../../domain/flow-catalog.ts").replace("\r\n", "\n");
    let entries: Vec<_> = catalog.split("\n    flowType: \"").skip(1).collect();
    assert_eq!(entries.len(), FLOWS.len());
    for (entry, flow) in entries.iter().zip(&FLOWS) {
        let after = |name: &str| {
            let at = entry.find(&format!("\n    {name}: ")).unwrap() + name.len() + 7;
            &entry[at..]
        };
        assert_eq!(entry.split('"').next(), Some(flow.name));
        assert_eq!(
            after("defaultResolution").split('"').nth(1),
            Some(flow.default)
        );
        let resolves = after("autoResolvesOnSellerSilence").split(',').next();
        assert_eq!(resolves, Some(if flow.resolves { "true" } else { "false" }));
        let allowed = after("allowedResolutions").split(']').next().unwrap();
        let allowed: Vec<_> = allowed.split('"').skip(1).step_by(2).collect();
        assert_eq!(allowed, flow.allowed, "{}", flow.name);
        // Only one flow brings its own finding for a silent seller.
        assert_eq!(
            entry.contains("automatedResolutionResponsibility"),
            flow.name == "buyer-cancel-request"
        );
    }
}

/// What the sweep decides, by name. The rules of a finding are pinned with the
/// projection's.
#[test]
fn the_rules_are_the_incumbent_text() {
    let lf = |text: &str| text.replace("\r\n", "\n");
    let domain = lf(include_str!("../../../../domain/domain.ts"));
    let common = lf(include_str!("../../../../domain/common.ts"));
    let ending = lf(include_str!("../../../../domain/return-ending.ts"));
    let refund = lf(include_str!("../../../../domain/order-refund.ts"));
    let policy = lf(include_str!("../../../../domain/return-flow-policy.ts"));
    let runtime = lf(include_str!("../../../../api/runtime.ts"));
    let money = lf(include_str!(
        "../../../../../../../../contracts/primitives/money.ts"
    ));
    let pin = |text: &str| (text.len(), fnv(text));
    let used = |source: &str, names: &[&str]| {
        let text: String = names.iter().map(|name| section(source, name)).collect();
        pin(&text)
    };
    let commands: String = [
        "EscalateSupportRequest",
        "ResolveSupportRequest",
        "CloseSupportRequest",
        "EmitSupportResponseReminder",
        "EmitSupportReviewReminder",
    ]
    .iter()
    .map(|name| {
        part(
            &domain,
            &format!("    case \"{name}\": {{\n"),
            "\n    case \"",
        )
    })
    .collect();
    let deliver = "    case \"RecordCarrierReturnDelivery\": {\n";
    let release = "    case \"ReleaseReturnRefund\": {\n";
    let sweep = "    sweepSupportRequestDeadlines: async (params, context) => {\n";
    assert_eq!(
        [
            pin(&commands),
            pin(part(&domain, deliver, "\n    case \"")),
            pin(part(&domain, release, "\n    default:")),
            used(&domain, &["assertRefundWaitsForNoRemedy", "addHours"]),
            used(&ending, &["remedyProposalPending"]),
            used(
                &domain,
                &[
                    "requiredChecklistSatisfied",
                    "isRefundReleaseResolution",
                    "assertReturnRefundReleaseAllowed",
                    "selectAffectedLineItems",
                    "assertRefundAmountWithinAffectedLines",
                    "refundAmountForResolution",
                    "AUTO_CLOSE_DAYS_AFTER_RESOLUTION",
                    "autoCloseDueAtFor",
                ]
            ),
            pin(part(&domain, "export const evolveSupportRequest", "\n};\n")),
            pin(part(&runtime, sweep, "\n    listSupportOperationsQueue:")),
            used(&runtime, &["fractionalPointIso"]),
            pin(part(
                &runtime,
                "  async function refundBasisFor(",
                "\n  }\n"
            )),
            used(&refund, &["fullSupportRefundAmount"]),
            used(&domain, &["resolutionRefundAmount"]),
            used(&money, &["applyMoneyRatio", "roundRational"]),
            pin(&policy),
            used(&common, &["normalizeCurrencyCode"]),
            used(
                &money,
                &[
                    "MONEY_AMOUNT_MAX_CENTS",
                    "parseMoneyCents",
                    "trySignedMoneyToCents",
                    "centsToMoneyAmount",
                    "sumMoneyAmounts",
                    "compareMoneyAmounts",
                ]
            ),
        ],
        [
            (7135, 16410351789887873106),
            (1148, 15548554362090589551),
            (1362, 14156327567705551253),
            (476, 16107900242907260671),
            (270, 13632787796118450182),
            (4936, 11745171408308796739),
            (10013, 14449868434342839654),
            (12335, 4622079197874788146),
            (199, 17167462370656586046),
            (562, 8914376557094744252),
            (1149, 891318701578848163),
            (824, 17118373385935244865),
            (1490, 12128680824314705488),
            (911, 16728848717273285203),
            (254, 16596866607208164394),
            (1632, 7567576628754836121),
        ],
        "a rule the sweep applies changed: revisit the port"
    );
}

#[test]
fn a_silent_seller_resolves_the_case_to_its_flows_default() {
    let (kind, data) = one(&[opened(json!({}))], &silent("product-damaged"));
    assert_eq!(kind, RESOLVED);
    assert_eq!(
        data,
        json!({
            "supportRequestId": ID,
            "orderId": "ord_1",
            "buyerAccountId": "acc_b",
            "sellerAccountId": "acc_s",
            "flowType": "product-damaged",
            "resolution": {
                "resolutionType": "return-for-refund",
                "summary": "Automatically resolved: the seller did not respond within the 48-hour support window.",
                "refundAmount": "80.00",
                "resolvedByAccountId": null,
                "resolvedByRole": null,
                "resolvedAt": NOW,
                "responsibility": "undetermined",
                "evidenceBasis": {
                    "type": "deterministic-policy",
                    "reference": "support-policy.seller-response-deadline.v1",
                },
                "responsibilityReasonCode": "product-damaged.seller-response-deadline-expired",
            },
            "autoCloseDueAt": WEEK_ON,
        })
    );
    // A cancellation refunds nothing itself and is the buyer's own.
    let flow = "buyer-cancel-request";
    let (_, data) = one(&[opened(json!({ "flowType": flow }))], &silent(flow));
    let resolution = &data["resolution"];
    assert_eq!(resolution["refundAmount"], Value::Null);
    assert_eq!(resolution["responsibility"], "buyer");
    assert_eq!(
        resolution["evidenceBasis"]["reference"],
        "support-policy.buyer-cancellation-seller-silence.v1"
    );
    assert_eq!(
        resolution["responsibilityReasonCode"],
        "buyer-cancel-request.buyer-requested-cancellation"
    );
}

#[test]
fn affected_lines_cap_the_refund() {
    let line = |id: &str, amount: &str, code: &str| json!({ "lineId": id, "amount": amount, "currencyCode": code });
    let refund = |items: Value| {
        let (kind, data) = one(
            &[opened(json!({})), lines(items)],
            &silent("product-damaged"),
        );
        (kind, data["resolution"]["refundAmount"].clone())
    };
    assert_eq!(
        refund(json!([
            line("l1", "10.5", " USD "),
            line("l2", "0.05", "usd")
        ])),
        (RESOLVED, json!("10.55"))
    );
    assert_eq!(refund(json!([])), (RESOLVED, json!("80.00")));
    // What the domain refuses goes to support.
    for refused in [
        json!([line("l1", "1.00", "usd"), line("l1", "1.00", "usd")]),
        json!([line("l1", "1.00", "usd"), line("l2", "1.00", "eur")]),
        json!([line("l1", "1.00", "us")]),
    ] {
        assert_eq!(refund(refused).0, ESCALATED);
    }
    // What throws a plain error ends the pass.
    for thrown in [
        json!([line("l1", "ten", "usd")]),
        json!([
            line("l1", "9999999999.99", "usd"),
            line("l2", "0.01", "usd")
        ]),
        json!([{ "lineId": "l1", "amount": "1.00" }]),
    ] {
        let history = [opened(json!({})), lines(thrown)];
        assert!(decide(&history, &silent("product-damaged"), NOW).is_err());
    }
}

/// 48.00 of items in two lines, 5.00 shipping, 4.20 sales tax on both and 1.50 of the
/// checkout fee.
fn paid() -> Basis {
    Basis {
        lines: vec!["l1".into(), "l2".into()],
        items: 4800,
        tax: 420,
        taxable: 5300,
        paid: 5870,
        refunded: 0,
    }
}

#[test]
fn a_full_refund_gives_back_what_was_paid_or_the_items_with_their_tax() {
    let line =
        |id: &str, amount: &str| json!({ "lineId": id, "amount": amount, "currencyCode": "usd" });
    let both = || json!([line("l1", "18.00"), line("l2", "30.00")]);
    let refund = |flow: &str, items: Value, basis: &Basis| {
        let history = [opened(json!({ "flowType": flow })), lines(items)];
        let (kind, data) = super::decide(&history, &silent(flow), Some(basis), NOW)
            .unwrap()
            .unwrap();
        if kind == ESCALATED {
            assert_eq!((kind, data), escalation(UNSAFE));
            return None;
        }
        Some(data["resolution"]["refundAmount"].as_str()?.to_owned())
    };
    let gives = |flow: &str, items: Value, basis: Basis| refund(flow, items, &basis);
    let some = |amount: &str| Some(amount.to_owned());
    for flow in ["product-damaged", "product-not-received"] {
        // Everything, also when the case names no line of it.
        assert_eq!(gives(flow, both(), paid()), some("58.70"));
        assert_eq!(gives(flow, json!([]), paid()), some("58.70"));
        // One of two lines: 18.00 and 4.20 * 18.00 / 53.00 of the tax.
        assert_eq!(
            gives(flow, json!([line("l1", "18.00")]), paid()),
            some("19.43")
        );
        // Never more than what is left of the order, and support decides when nothing is.
        let refunded = |refunded: i64| Basis { refunded, ..paid() };
        assert_eq!(gives(flow, both(), refunded(5000)), some("8.70"));
        assert_eq!(
            gives(flow, json!([line("l1", "18.00")]), refunded(5000)),
            some("8.70")
        );
        for all in [5870, 6000] {
            assert_eq!(gives(flow, both(), refunded(all)), None);
        }
    }
    // A buyer who changed their mind gets the items and their tax back.
    let flow = "return-request";
    assert_eq!(gives(flow, both(), paid()), some("51.80"));
    assert_eq!(gives(flow, json!([]), paid()), some("51.80"));
    // Tax is on the items where no larger taxable amount is recorded, a half cent rounds up,
    // and an order without items or tax has none.
    let taxed = |items: i64, tax: i64, taxable: i64| Basis {
        items,
        tax,
        taxable,
        ..paid()
    };
    assert_eq!(gives(flow, both(), taxed(4800, 420, 0)), some("52.20"));
    assert_eq!(gives(flow, both(), taxed(100, 420, 0)), some("52.20"));
    assert_eq!(gives(flow, both(), taxed(4800, 1, 9600)), some("48.01"));
    assert_eq!(gives(flow, both(), taxed(4800, 1, 9601)), some("48.00"));
    assert_eq!(gives(flow, json!([]), taxed(0, 420, 0)), None);
    // The lines' amounts are only read where they are what is refunded.
    let unread = || json!([line("l1", "ten"), line("l2", "30.00")]);
    assert_eq!(gives("product-damaged", unread(), paid()), some("58.70"));
    let history = [opened(json!({ "flowType": flow })), lines(unread())];
    let thrown = super::decide(&history, &silent(flow), Some(&paid()), NOW);
    assert_eq!(thrown, Err(Stop::Poison));
}

#[test]
fn a_refund_of_nothing_goes_to_support() {
    let step = silent("product-damaged");
    for total in ["0.00", "-5.00"] {
        let history = [opened(json!({ "orderTotalAmount": total }))];
        assert_eq!(one(&history, &step), escalation(UNSAFE));
    }
    let nothing = json!([{ "lineId": "l1", "amount": "0.00", "currencyCode": "usd" }]);
    let history = [opened(json!({})), lines(nothing)];
    assert_eq!(one(&history, &step), escalation(UNSAFE));
    // An order without a total still has its decision, and a total that is no amount throws.
    let history = [opened(json!({ "orderTotalAmount": null }))];
    assert_eq!(
        one(&history, &step).1["resolution"]["refundAmount"],
        Value::Null
    );
    let history = [opened(json!({ "orderTotalAmount": "ten" }))];
    assert_eq!(decide(&history, &step, NOW), Err(Stop::Poison));
}

#[test]
fn a_decision_that_stands_is_not_worked_out_again() {
    let unread = json!([{ "lineId": "l1", "amount": "ten", "currencyCode": "usd" }]);
    let step = silent("product-damaged");
    let after = |kind: &str| {
        let history = [opened(json!({})), lines(unread.clone()), decision(kind)];
        decide(&history, &step, NOW)
    };
    assert_eq!(after(RETURN_FOR_REFUND), Ok(None));
    assert_eq!(after("full-refund"), Err(Stop::Poison));
}

#[test]
fn only_a_silent_seller_s_refund_needs_the_order_s_amounts() {
    let needs: Vec<_> = FLOWS
        .iter()
        .map(|flow| flow.name)
        .filter(|name| needs_basis(name))
        .collect();
    assert_eq!(
        needs,
        [
            "product-not-received",
            "product-not-as-described",
            "product-damaged",
            "return-request",
        ]
    );
    assert!(needs_basis(" product-damaged "));
    assert!(!needs_basis("other"));
}

#[test]
fn a_return_without_evidence_or_of_high_value_goes_to_support() {
    let flow = "return-request";
    let run = |changes: Value| {
        let case = with(&json!({ "flowType": flow }), changes);
        one(&[opened(case)], &silent(flow))
    };
    let item = |required: bool, at: Value| json!([{ "required": required, "satisfiedAt": at }]);
    assert_eq!(
        run(json!({ "checklist": item(true, json!(OPEN)) })).0,
        RESOLVED
    );
    assert_eq!(
        run(json!({ "checklist": item(false, Value::Null) })).0,
        RESOLVED
    );
    assert_eq!(run(json!({ "orderTotalAmount": null })).0, RESOLVED);
    assert_eq!(run(json!({ "orderTotalAmount": "249.99" })).0, RESOLVED);
    assert_eq!(
        run(json!({ "checklist": item(true, Value::Null) })),
        escalation(UNSAFE)
    );
    assert_eq!(
        run(json!({ "orderTotalAmount": "250.00" })),
        escalation(UNSAFE)
    );
    // Evidence replaces the checklist.
    let evidence =
        json!({ "status": "waiting-on-seller", "updatedChecklist": item(true, json!(OPEN)) });
    let history = [
        opened(json!({ "flowType": flow, "checklist": item(true, Value::Null) })),
        fact(EVIDENCE, evidence),
    ];
    assert_eq!(one(&history, &silent(flow)).0, RESOLVED);
}

#[test]
fn a_silent_case_that_moved_on_is_escalated_or_left() {
    // The page's flow has no default that is safe without a person.
    let flow = "missing-products";
    assert_eq!(
        one(&[opened(json!({ "flowType": flow }))], &silent(flow)),
        escalation("Support deadline reached; this flow requires support to determine the remedy.")
    );
    // Escalated since, and back with the seller: only support resolves it now.
    let escalated = || fact(ESCALATED, json!({ "escalatedAt": DUE }));
    let step = silent("product-damaged");
    let history = [opened(json!({})), escalated(), moved("waiting-on-seller")];
    assert_eq!(one(&history, &step), escalation(UNSAFE));
    // Already with support, decided, or over.
    for last in [
        escalated(),
        decision("full-refund"),
        fact(CLOSED, json!({})),
        fact(CANCELLED, json!({})),
    ] {
        assert_eq!(decide(&[opened(json!({})), last], &step, NOW), Ok(None));
    }
    assert_eq!(decide(&[], &step, NOW), Ok(None));
    // An unknown flow on the page ends the pass, and one in the stream alone is
    // a refusal.
    assert_eq!(
        decide(&[opened(json!({}))], &silent("other"), NOW),
        Err(Stop::Poison)
    );
    let history = [opened(json!({ "flowType": "other" }))];
    assert_eq!(one(&history, &step), escalation(UNSAFE));
}

#[test]
fn a_reminder_is_sent_once_to_the_party_that_is_waited_on() {
    let data = |flow: &str| {
        let (kind, data) = one(&[opened(json!({ "flowType": flow }))], &Step::RemindSeller);
        assert_eq!(kind, RESPONSE_REMINDER);
        data
    };
    assert_eq!(
        data("wrong-product-received"),
        json!({
            "supportRequestId": ID,
            "remindedAt": NOW,
            "actingRole": "seller",
            "dueAt": DUE,
            "deadlineOutcome": { "type": "automatic-resolution", "resolutionType": "replacement" },
        })
    );
    assert_eq!(
        data("missing-products")["deadlineOutcome"],
        json!({ "type": "support-review" })
    );
    let left = |history: &[Fact], step: &Step| assert_eq!(decide(history, step, NOW), Ok(None));
    let sent = fact(RESPONSE_REMINDER, json!({ "remindedAt": OPEN }));
    left(&[opened(json!({})), sent], &Step::RemindSeller);
    left(&[opened(json!({})), moved(READY)], &Step::RemindSeller);
    left(
        &[opened(json!({ "sellerResponseDueAt": null }))],
        &Step::RemindSeller,
    );

    let review = opened(json!({ "status": READY, "supportReviewDueAt": DUE }));
    assert_eq!(
        one(std::slice::from_ref(&review), &Step::RemindSupport),
        (
            REVIEW_REMINDER,
            json!({ "supportRequestId": ID, "remindedAt": NOW, "dueAt": DUE })
        )
    );
    let sent = fact(REVIEW_REMINDER, json!({ "remindedAt": OPEN }));
    left(&[review, sent], &Step::RemindSupport);
    left(&[opened(json!({ "status": READY }))], &Step::RemindSupport);
    left(
        &[opened(json!({ "supportReviewDueAt": DUE }))],
        &Step::RemindSupport,
    );
}

#[test]
fn an_overdue_case_goes_to_support() {
    let history = [opened(json!({})), moved("waiting-on-buyer")];
    assert_eq!(
        one(&history, &Step::Overdue),
        escalation("Support deadline reached.")
    );
    let history = [opened(json!({})), moved(READY)];
    assert_eq!(decide(&history, &Step::Overdue, NOW), Ok(None));
}

#[test]
fn a_decided_case_closes_once_its_remedy_is_complete() {
    let closed = (
        CLOSED,
        json!({ "supportRequestId": ID, "orderId": "ord_1", "closedAt": NOW }),
    );
    let mut history = vec![opened(json!({})), decision("full-refund")];
    assert_eq!(one(&history, &Step::Close), closed);
    history.push(fact(REMEDY_AUTHORIZED, json!({ "remedyId": "rem_1" })));
    assert_eq!(decide(&history, &Step::Close, NOW), Ok(None));
    history.push(fact(REMEDY_COMPLETED, json!({ "remedyId": "rem_2" })));
    assert_eq!(decide(&history, &Step::Close, NOW), Ok(None));
    history.push(fact(REMEDY_COMPLETED, json!({ "remedyId": "rem_1" })));
    history.push(fact(UNPAGED[0], json!({})));
    assert_eq!(one(&history, &Step::Close), closed);
    history.push(fact(CLOSED, json!({})));
    assert_eq!(decide(&history, &Step::Close, NOW), Ok(None));
    assert_eq!(decide(&[opened(json!({}))], &Step::Close, NOW), Ok(None));
}

#[test]
fn a_delivered_return_releases_its_refund_after_the_window() {
    let delivered = |due: &str| fact(RETURN_DELIVERED, json!({ "returnRefundReleaseDueAt": due }));
    let mut history = vec![
        opened(json!({})),
        decision(RETURN_FOR_REFUND),
        delivered(NOW),
    ];
    assert_eq!(
        one(&history, &Step::Release),
        (
            RETURN_RELEASED,
            json!({
                "supportRequestId": ID,
                "orderId": "ord_1",
                "releasedAt": NOW,
                "releasedByAccountId": null,
                "releasedByRole": null,
            })
        )
    );
    history.push(delivered("2026-12-10T08:30:00.001Z"));
    assert_eq!(decide(&history, &Step::Release, NOW), Ok(None));
    history.push(delivered(DUE));
    history.push(fact(RETURN_DISPUTED, json!({})));
    assert_eq!(decide(&history, &Step::Release, NOW), Ok(None));
    // Nor once it was released, or support decided on it.
    for ended in [
        fact(RETURN_RELEASED, json!({})),
        fact(RETURN_DECIDED, json!({ "outcome": "none" })),
        fact(RETURN_DECIDED, json!({ "outcome": "part" })),
    ] {
        let history = [opened(json!({})), delivered(DUE), ended];
        assert_eq!(decide(&history, &Step::Release, NOW), Ok(None));
    }
}

fn proposal(changes: Value) -> Fact {
    let workflow = json!({
        "terms": { "remedyId": "rem_1", "reasonCode": "goodwill", "idempotencyKey": "propose-1" },
        "requiredApprovalCount": 1,
        "requiresElevatedApproval": false,
        "approvals": [],
        "status": "approval-pending",
        "auditTrail": [],
    });
    fact(
        REMEDY_PROPOSED,
        json!({ "workflow": with(&workflow, changes) }),
    )
}

/// The outcome of the coverage a proposal asked for.
fn coverage(remedy: &str, key: &str, outcome: &str) -> Fact {
    let effect = json!({
        "effect": "coverage-reservation",
        "outcome": outcome,
        "idempotencyKey": key,
        "reasonCode": null,
        "occurredAt": OPEN,
    });
    fact(
        EFFECT_RECORDED,
        json!({ "remedyId": remedy, "fact": effect }),
    )
}

fn of_remedy(kind: &str, changes: Value) -> Fact {
    fact(kind, with(&json!({ "remedyId": "rem_1" }), changes))
}

#[test]
fn a_return_the_carrier_delivered_starts_its_window() {
    let returned = || vec![opened(json!({})), decision(RETURN_FOR_REFUND)];
    let step = |at: &str| Step::Delivered { at: at.into() };
    let event = |at: &str, due: &str| {
        let data = json!({
            "supportRequestId": ID,
            "orderId": "ord_1",
            "deliveredAt": at,
            "returnRefundReleaseDueAt": due,
            "recordedByAccountId": null,
            "recordedByRole": null,
        });
        (RETURN_DELIVERED, data)
    };
    // The window runs from the delivery, or from now when that is known more
    // than a day late.
    for (at, due) in [
        ("2026-12-10T08:00:00.123Z", "2026-12-15T08:00:00.123Z"),
        ("2026-12-09T08:30:00.000Z", "2026-12-14T08:30:00.000Z"),
        ("2026-12-09T08:29:59.999Z", "2026-12-15T08:30:00.000Z"),
        (OPEN, "2026-12-15T08:30:00.000Z"),
    ] {
        assert_eq!(one(&returned(), &step(at)), event(at, due));
    }
    // A case that closed while the item was on its way still waits for it.
    let mut closed = returned();
    closed.push(fact(CLOSED, json!({})));
    assert_eq!(one(&closed, &step(NOW)).0, RETURN_DELIVERED);

    let left = |history: &[Fact]| assert_eq!(decide(history, &step(NOW), NOW), Ok(None));
    left(&[]);
    left(&[opened(json!({}))]);
    left(&[opened(json!({})), decision("full-refund")]);
    let mut recorded = returned();
    let due = json!({ "returnRefundReleaseDueAt": WEEK_ON });
    recorded.push(fact(RETURN_DELIVERED, due));
    left(&recorded);
    let mut remedied = returned();
    remedied.push(of_remedy(REMEDY_AUTHORIZED, json!({})));
    left(&remedied);
}

#[test]
fn a_return_s_refund_waits_while_a_remedy_is_proposed() {
    let waits = |facts: Vec<Fact>| {
        let mut history = vec![opened(json!({})), decision(RETURN_FOR_REFUND)];
        history.extend(facts);
        let delivery = decide(&history, &Step::Delivered { at: NOW.into() }, NOW).unwrap();
        history.push(fact(
            RETURN_DELIVERED,
            json!({ "returnRefundReleaseDueAt": DUE }),
        ));
        let release = decide(&history, &Step::Release, NOW).unwrap();
        // Both ask the same of a proposal.
        assert_eq!(delivery.is_none(), release.is_none());
        release.is_none()
    };
    let approved = |remedy: &str| {
        let approval = json!({ "idempotencyKey": "approve-1", "approvedAt": OPEN });
        fact(
            REMEDY_APPROVED,
            json!({ "remedyId": remedy, "approval": approval }),
        )
    };
    let asked = |kind: &str, key: &str| of_remedy(kind, json!({ "idempotencyKey": key }));
    let pending = || proposal(json!({ "status": "reservation-pending" }));
    assert!(!waits(vec![]));
    for status in ["reservation-pending", "approval-pending", "approved"] {
        assert!(waits(vec![proposal(json!({ "status": status }))]));
    }
    for status in ["reservation-rejected", "expired", "correction-requested"] {
        assert!(!waits(vec![proposal(json!({ "status": status }))]));
    }
    // Coverage and support's own decisions move the proposal they name.
    assert!(!waits(vec![
        pending(),
        coverage("rem_1", "c-1", "failed-terminal")
    ]));
    assert!(waits(vec![
        pending(),
        coverage("rem_2", "c-1", "failed-terminal")
    ]));
    assert!(waits(vec![
        pending(),
        coverage("rem_1", "c-1", "satisfied")
    ]));
    assert!(!waits(vec![pending(), asked(CORRECTION_REQUESTED, "k-1")]));
    assert!(waits(vec![pending(), asked(RETRY_REQUESTED, "k-1")]));
    assert!(waits(vec![pending(), approved("rem_1")]));
    // An approval of another proposal is not one of this.
    let corrected = |last: Fact| vec![pending(), asked(CORRECTION_REQUESTED, "k-1"), last];
    assert!(!waits(corrected(approved("rem_2"))));
    assert!(waits(corrected(approved("rem_1"))));
    assert!(waits(corrected(proposal(json!({})))));
    // Each fact counts once, by its key: also one that came before the proposal.
    let failed = || coverage("rem_1", "c-1", "failed-terminal");
    assert!(waits(vec![failed(), pending(), failed()]));
    assert!(waits(vec![
        coverage("rem_2", "c-1", "satisfied"),
        pending(),
        failed()
    ]));
    assert!(!waits(vec![
        pending(),
        failed(),
        coverage("rem_1", "c-1", "satisfied")
    ]));
    assert!(waits(vec![
        pending(),
        asked(RETRY_REQUESTED, "c-1"),
        failed()
    ]));
    // A waiver changes nothing without the remedy, and a remedy is one either way.
    let waived = of_remedy(
        EFFECT_WAIVED,
        json!({ "waiver": { "idempotencyKey": "c-1" } }),
    );
    assert!(!waits(vec![pending(), waived.clone(), failed()]));
    let authorized = of_remedy(REMEDY_AUTHORIZED, json!({ "occurredAt": OPEN }));
    assert!(waits(vec![pending(), authorized, waived, failed()]));
}

#[test]
fn a_proposal_the_domain_cannot_read_ends_the_pass() {
    let bare = fact(
        REMEDY_PROPOSED,
        json!({ "workflow": { "status": "approved" } }),
    );
    let approved = of_remedy(REMEDY_APPROVED, json!({ "approval": {} }));
    let history = [opened(json!({})), bare, approved];
    assert_eq!(decide(&history, &Step::Overdue, NOW), Err(Stop::Poison));
}

#[test]
fn a_stored_fact_the_domain_cannot_read_never_decides() {
    // `assertNever` is a domain error, so the case is left.
    let unknown = fact("support.support-request.renamed", json!({}));
    assert_eq!(
        decide(&[opened(json!({})), unknown], &Step::Overdue, NOW),
        Ok(None)
    );
    let bare = fact(OPENED, json!("case"));
    assert_eq!(decide(&[bare], &Step::Overdue, NOW), Err(Stop::Data));
}

#[test]
fn a_page_time_is_read_as_the_worker_reads_it() {
    let (open, due) = ("2026-12-01 00:00:00+00", "2026-12-03 00:00:00.5+00");
    assert_eq!(hours(open, due), Ok(48));
    assert_eq!(hours(open, "2026-12-01 01:30:00+00"), Ok(2));
    assert_eq!(hours(open, "2026-12-01 01:29:59.999+00"), Ok(1));
    let due = "2026-12-03 00:00:00+00";
    assert_eq!(reached(open, due, 2, "2026-12-02T00:00:00.000Z"), Ok(true));
    assert_eq!(reached(open, due, 2, "2026-12-01T23:59:59.999Z"), Ok(false));
    assert_eq!(reached(open, due, 3, "2026-12-02T12:00:00.000Z"), Ok(true));
    // Three quarters of 1 ms is no time at all.
    let soon = "2026-12-01 00:00:00.001+00";
    assert_eq!(reached(open, soon, 3, "2026-12-01T00:00:00.000Z"), Ok(true));
    assert_eq!(hours(open, "infinity"), Err(Stop::Time));
}
