use super::*;
use crate::tests::{fact, fnv, section, with};

const ID: &str = "sup_1";
const OPEN: &str = "2026-12-01T00:00:00.000Z";
const DUE: &str = "2026-12-03T00:00:00.000Z";
const NOW: &str = "2026-12-10T08:30:00.000Z";
const WEEK_ON: &str = "2026-12-17T08:30:00.000Z";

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
    let release = "    case \"ReleaseReturnRefund\": {\n";
    let sweep = "    sweepSupportRequestDeadlines: async (params, context) => {\n";
    assert_eq!(
        [
            pin(&commands),
            pin(part(&domain, release, "\n    default:")),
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
            (7386, 1693640906823208695),
            (1317, 1617055537826188750),
            (4045, 15921897601189782084),
            (9866, 12372315574525565356),
            (10722, 7654846215800225662),
            (199, 17167462370656586046),
            (657, 14877377523642627186),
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
    let history = [
        opened(json!({})),
        escalated(),
        moved("waiting-on-seller"),
    ];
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
    let released = fact(RETURN_RELEASED, json!({}));
    let history = [opened(json!({})), delivered(DUE), released];
    assert_eq!(decide(&history, &Step::Release, NOW), Ok(None));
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
