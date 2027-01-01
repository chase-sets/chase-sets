use super::*;
use crate::{
    amounts::{fee_share, of_capture, of_page, remaining},
    payment::{Completed, Payment, Status},
    refund::{Refund, Standing, Terms},
    release::{Held, Release},
};
use serde_json::json;

const AT: &str = "2026-12-24T12:00:00.000Z";
const LATER: &str = "2026-12-24T13:00:00.000Z";

pub(crate) fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn object(value: Value) -> Data {
    value.as_object().unwrap().clone()
}

fn with(mut value: Value, more: Value) -> Value {
    value.as_object_mut().unwrap().extend(object(more));
    value
}

fn orders(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| (*id).to_owned()).collect()
}

/// A payment of two orders, 20.00 and 10.00, with 5.00 of it from wallet balance.
fn created() -> Value {
    json!({
        "paymentId": "pay_1",
        "buyerAccountId": "acc_1",
        "orderIds": ["ord_1", "ord_2"],
        "orderRefundCaps": [
            { "orderId": "ord_1", "amount": "20.00" },
            { "orderId": "ord_2", "amount": "10.00" },
        ],
        "amount": "30.00",
        "balanceCreditAmount": "5.00",
        "processorAmount": "25.00",
        "sellerPayouts": [
            { "orderId": "ord_1", "sellerPayoutAmount": "18.00" },
            { "orderId": "ord_2", "sellerPayoutAmount": "9.00" },
        ],
        "currencyCode": "usd",
        "processorName": "stripe",
        "processorPaymentReference": "pi_1",
        "createdAt": AT,
    })
}

fn captured() -> Fact {
    fact(CAPTURED, json!({ "paymentId": "pay_1", "capturedAt": AT }))
}

fn paid(root: Value, more: impl IntoIterator<Item = Fact>) -> Payment {
    let mut history = vec![fact(payment::CREATED, root), captured()];
    history.extend(more);
    payment::fold(&history).unwrap().unwrap()
}

/// What a payment decides, taken as its next fact.
fn next(payment: &mut Payment, event: Option<Event>) -> Value {
    let (kind, fact) = event.unwrap();
    payment.evolve(kind, fact.as_object().unwrap()).unwrap();
    fact
}

fn refused<T: std::fmt::Debug>(decided: Result<T, Refusal>) -> String {
    match decided {
        Err(Refusal::Rule(words)) => words,
        other => panic!("{other:?}"),
    }
}

#[test]
fn a_payment_stands_where_its_facts_leave_it() {
    assert_eq!(payment::fold(&[]), Ok(None));
    let recorded = || fact(payment::RECORDED, created());
    let attached = json!({ "paymentId": "pay_1", "processorPaymentReference": "pi_2" });
    let attached = || fact(payment::ATTACHED, attached.clone());
    let stands = |history: &[Fact]| {
        let payment = payment::fold(history).unwrap().unwrap();
        (payment.status, payment.captured)
    };
    assert_eq!(stands(&[recorded()]), (Status::ProviderPending, false));
    let again = [recorded(), attached(), fact(payment::CREATED, created())];
    assert_eq!(stands(&again), (Status::PendingConfirmation, false));
    let failed = [recorded(), fact(payment::REJECTED, attached().payload)];
    assert_eq!(stands(&failed), (Status::Failed, false));
    let whole = [fact(payment::CREATED, created()), captured()];
    assert_eq!(stands(&whole), (Status::Captured, true));
    // Neither begins twice, and nothing else begins one.
    for history in [
        vec![captured()],
        vec![recorded(), fact(payment::CREATED, created())],
        vec![fact(payment::CREATED, created()), attached()],
        vec![
            fact(payment::CREATED, created()),
            fact("payments.new-fact", json!({})),
        ],
    ] {
        assert_eq!(payment::fold(&history), Err(Stop::Data));
    }
}

#[test]
fn stripe_gives_back_what_it_charged_before_wallet_balance_is() {
    let mut payment = paid(created(), []);
    let first = payment.request("rfd_1", &orders(&["ord_1"]), 2000, AT);
    let first = next(&mut payment, first.unwrap());
    assert_eq!(
        first,
        json!({
            "paymentId": "pay_1", "refundId": "rfd_1", "orderIds": ["ord_1"],
            "amount": "20.00", "requestedAt": AT,
        })
    );
    assert_eq!(payment.remaining(&orders(&["ord_1"]), "rfd_2"), 0);
    assert_eq!(payment.remaining(&orders(&["ord_1"]), "rfd_1"), 2000);
    assert_eq!(payment.holding(&orders(&["ord_1"]), "rfd_2"), ["rfd_1"]);
    assert!(payment.holding(&orders(&["ord_2"]), "rfd_2").is_empty());
    // 5.00 of the second is all that Stripe still has.
    let second = payment.request("rfd_2", &orders(&["ord_2"]), 1000, AT);
    let second = next(&mut payment, second.unwrap());
    assert_eq!(second["balanceCreditRefundAmount"], "5.00");
    // Asked for again it is the same refund, and only the same one.
    let same = payment.request("rfd_2", &orders(&["ord_2"]), 1000, LATER);
    assert_eq!(same, Ok(None));
    assert_eq!(
        refused(payment.request("rfd_2", &orders(&["ord_2"]), 900, LATER)),
        "Refund request does not match the existing payment refund request."
    );
}

#[test]
fn a_refund_is_refused_in_the_incumbent_s_words() {
    let payment = paid(created(), []);
    let ask =
        |of: &Payment, ids: &[&str], cents| refused(of.request("rfd_9", &orders(ids), cents, AT));
    let pending = payment::fold(&[fact(payment::CREATED, created())]);
    let pending = pending.unwrap().unwrap();
    let words = [
        ask(&pending, &["ord_1"], 100),
        ask(&payment, &["ord_3"], 100),
        ask(&payment, &["ord_1"], 0),
        ask(&payment, &["ord_1"], 3001),
        ask(&payment, &["ord_1"], 2001),
    ];
    let source = plain(include_str!("../../../../payments/domain/domain.ts"));
    let [rest @ .., nothing, over, past] = &words[..] else {
        panic!("{words:?}");
    };
    // The money rule says its own.
    assert_eq!(nothing, "Refund amount must be greater than zero.");
    for words in rest.iter().chain([over, past]) {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

#[test]
fn a_refund_wholly_from_wallet_balance_is_recorded_as_done() {
    let root = with(
        created(),
        json!({ "balanceCreditAmount": "30.00", "processorAmount": "0.00" }),
    );
    let mut payment = paid(root, []);
    let ids = orders(&["ord_1"]);
    let request = payment.request("rfd_1", &ids, 2000, AT).unwrap();
    assert_eq!(
        next(&mut payment, request)["balanceCreditRefundAmount"],
        "20.00"
    );
    let done = Completed {
        refund: Some("rfd_1"),
        orders: &ids,
        cents: 2000,
        credit: 2000,
        reference: "balance-credit-refund:rfd_1",
        status: "balance-credit-refunded",
        at: AT,
    };
    let more = Completed {
        credit: 1000,
        ..done
    };
    assert_eq!(
        refused(payment.refund(more)),
        "Wallet balance refund does not match the refund request."
    );
    let refunded = payment.refund(done).unwrap();
    assert_eq!(
        next(&mut payment, refunded),
        json!({
            "paymentId": "pay_1", "refundId": "rfd_1", "orderIds": ["ord_1"],
            "buyerAccountId": "acc_1", "amount": "20.00", "refundedAmount": "20.00",
            "orderRefundAmounts": [{ "orderId": "ord_1", "amount": "20.00" }],
            "refundedOrderAmounts": [{ "orderId": "ord_1", "amount": "20.00" }],
            "orderRefundCaps": [
                { "orderId": "ord_1", "amount": "20.00" },
                { "orderId": "ord_2", "amount": "10.00" },
            ],
            "currencyCode": "usd", "processorName": "stripe",
            "processorPaymentReference": "pi_1",
            "sellerPayouts": [{ "orderId": "ord_1", "sellerPayoutAmount": "18.00" }],
            "processorRefundReference": "balance-credit-refund:rfd_1",
            "processorStatus": "balance-credit-refunded",
            "refundedAt": AT, "balanceCreditRefundAmount": "20.00",
        })
    );
    assert_eq!(payment.status, Status::PartiallyRefunded);
    assert_eq!(payment.refund(done), Ok(None));
    assert_eq!(
        payment.remaining(&orders(&["ord_1", "ord_2"]), "rfd_2"),
        1000
    );
}

/// A report of the dispute `id` over all 30.00, at a minute past noon.
fn disputed(id: &str, state: Option<&str>, minute: u8) -> Fact {
    let report = json!({
        "paymentId": "pay_1", "providerDisputeId": id, "disputeLifecycleState": state,
        "amount": "30.00", "disputeMessage": null,
        "disputedAt": format!("2026-12-24T12:{minute:02}:00.000Z"),
    });
    fact(payment::DISPUTED, report)
}

#[test]
fn a_refund_waits_for_every_dispute_and_a_lost_one_ends_it() {
    use Refusal::{DisputeLost, DisputeOpen};
    let (created, updated) = (Some("created"), Some("updated"));
    let (won, lost) = (Some("won"), Some("lost"));
    for (reports, refusal) in [
        (vec![("dp_1", created, 1)], Some(DisputeOpen)),
        (vec![("dp_1", updated, 1)], Some(DisputeOpen)),
        (vec![("dp_1", created, 1), ("dp_1", won, 2)], None),
        (
            vec![("dp_1", created, 1), ("dp_1", lost, 2)],
            Some(DisputeLost),
        ),
        // Told out of order, and at the same time.
        (vec![("dp_1", won, 2), ("dp_1", updated, 1)], None),
        (vec![("dp_1", won, 2), ("dp_1", updated, 2)], None),
        (vec![("dp_1", updated, 2), ("dp_1", won, 2)], None),
        (vec![("dp_1", won, 2), ("dp_1", lost, 2)], Some(DisputeLost)),
        // A later report opens it again.
        (
            vec![("dp_1", won, 2), ("dp_1", updated, 3)],
            Some(DisputeOpen),
        ),
        // One that is open goes before one that is lost.
        (
            vec![("dp_1", lost, 1), ("dp_2", created, 2)],
            Some(DisputeOpen),
        ),
        (vec![("dp_1", lost, 1), ("dp_2", won, 2)], Some(DisputeLost)),
    ] {
        let told = reports
            .iter()
            .map(|&(id, state, at)| disputed(id, state, at));
        let payment = paid(self::created(), told.collect::<Vec<_>>());
        assert_eq!(payment.status, Status::Disputed);
        let asked = payment.request("rfd_1", &orders(&["ord_1"]), 500, AT);
        assert_eq!(asked.err(), refusal, "{reports:?}");
    }
    // What was said of it before reports had a state. Nothing but the dispute decides.
    for (message, refusal) in [
        ("won", None),
        ("warning_closed", None),
        ("lost", Some(DisputeLost)),
        ("needs_response", Some(DisputeOpen)),
    ] {
        let mut told = disputed("dp_1", None, 1);
        told.payload["disputeMessage"] = message.into();
        told.payload["providerDisputeId"] = Value::Null;
        let payment = paid(self::created(), [told, captured()]);
        assert_eq!(payment.status, Status::Captured);
        let asked = payment.request("rfd_1", &orders(&["ord_1"]), 500, AT);
        assert_eq!(asked.err(), refusal, "{message}");
    }
    let source = plain(include_str!("../../../../payments/domain/domain.ts"));
    for words in [payment::DISPUTE_OPEN, payment::DISPUTE_LOST] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

/// The same of a dispute that is only a question of the bank's so far.
fn inquired(id: &str, state: Option<&str>, message: &str, minute: u8) -> Fact {
    let mut told = disputed(id, state, minute);
    told.payload["disputeMessage"] = message.into();
    told
}

#[test]
fn while_the_bank_only_asks_a_refund_returns_all_of_it_or_waits() {
    use Refusal::{DisputeLost, DisputeOpen};
    const ASKS: &str = "warning_needs_response";
    let all = ["ord_1", "ord_2"];
    let asked = |payment: &Payment, refund: &str, ids: &[&str], cents| {
        let asked = payment.request(refund, &orders(ids), cents, AT);
        asked.map(|event| event.is_some())
    };
    let open = Some("created");
    let asks = |id| inquired(id, open, ASKS, 1);
    let mut payment = paid(created(), [asks("dp_1")]);
    assert_eq!(asked(&payment, "rfd_1", &["ord_1"], 2000), Err(DisputeOpen));
    assert_eq!(asked(&payment, "rfd_1", &all, 2999), Err(DisputeOpen));
    let whole = payment.request("rfd_1", &orders(&all), 3000, AT).unwrap();
    next(&mut payment, whole);
    // The same request again is the one there is, and no other one goes beside it.
    assert_eq!(asked(&payment, "rfd_1", &all, 3000), Ok(false));
    assert_eq!(asked(&payment, "rfd_2", &all, 3000), Err(DisputeOpen));

    let told = [
        (vec![asks("dp_1"), asks("dp_2")], Ok(true)),
        // It became a dispute, also when its question is told of again after that.
        (
            vec![asks("dp_1"), disputed("dp_1", open, 2)],
            Err(DisputeOpen),
        ),
        (
            vec![disputed("dp_1", open, 2), asks("dp_1")],
            Err(DisputeOpen),
        ),
        (
            vec![asks("dp_1"), disputed("dp_2", open, 1)],
            Err(DisputeOpen),
        ),
        (
            vec![asks("dp_1"), disputed("dp_2", Some("lost"), 1)],
            Err(DisputeLost),
        ),
        (vec![inquired("dp_1", None, "warning_", 1)], Ok(true)),
        // The word is read as it stands.
        (
            vec![inquired("dp_1", None, "Warning_", 1)],
            Err(DisputeOpen),
        ),
        (
            vec![inquired("dp_1", None, " warning_", 1)],
            Err(DisputeOpen),
        ),
    ];
    for (at, (reports, whole)) in told.into_iter().enumerate() {
        let payment = paid(created(), reports);
        assert_eq!(asked(&payment, "rfd_1", &all, 3000), whole, "{at}");
    }
    // All of it is what earlier refunds left.
    let returned = json!({
        "refundId": "rfd_0", "amount": "20.00", "refundedAmount": "20.00", "orderIds": ["ord_1"],
        "orderRefundAmounts": [{ "orderId": "ord_1", "amount": "20.00" }],
    });
    let payment = paid(created(), [fact(payment::REFUNDED, returned), asks("dp_1")]);
    assert_eq!(asked(&payment, "rfd_1", &["ord_2"], 999), Err(DisputeOpen));
    assert_eq!(asked(&payment, "rfd_1", &["ord_2"], 1000), Ok(true));
    // The amount is looked at before the dispute is.
    let nothing = payment.request("rfd_2", &orders(&["ord_3"]), 0, AT);
    assert_eq!(refused(nothing), "Refund amount must be greater than zero.");
}

#[test]
fn a_dispute_after_a_full_refund_is_known_by_how_it_began() {
    const ASKS: &str = "warning_needs_response";
    let asks = |minute| inquired("dp_1", Some("created"), ASKS, minute);
    let refunded = |amount: &str| {
        let returned = json!({
            "refundId": "rfd_0", "amount": amount, "refundedAmount": amount, "orderIds": ["ord_1"],
        });
        fact(payment::REFUNDED, returned)
    };
    let wanted = |amount: &str| {
        let asked = json!({
            "refundId": "rfd_1", "amount": amount, "orderIds": ["ord_1"], "requestedAt": AT,
        });
        fact(payment::REFUND_REQUESTED, asked)
    };
    let dispute = |minute| disputed("dp_1", Some("created"), minute);
    let told = [
        (vec![asks(1), refunded("30.00")], true),
        (vec![asks(1), wanted("30.00")], true),
        (vec![asks(1), refunded("20.00"), wanted("10.00")], true),
        (vec![asks(1), refunded("20.00"), wanted("9.99")], false),
        (vec![asks(1)], false),
        (vec![refunded("30.00")], false),
        (vec![dispute(1), refunded("30.00")], false),
        // It stays one that began as a question, also when that is told of late.
        (vec![asks(1), dispute(2), refunded("30.00")], true),
        (vec![dispute(2), asks(1), refunded("30.00")], true),
    ];
    for (at, (history, was)) in told.into_iter().enumerate() {
        let payment = paid(created(), history);
        assert_eq!(payment.was_refunded_before("dp_1"), was, "{at}");
        assert!(!payment.was_refunded_before("dp_2"));
    }
}

#[test]
fn what_the_bank_did_not_give_back_is_left_of_a_payment() {
    let part = |id: &str, state: &str, amount: Value| {
        let mut told = disputed(id, Some(state), 1);
        told.payload["amount"] = amount;
        told
    };
    for (reports, left) in [
        (vec![part("dp_1", "lost", json!("30.00"))], Ok(0)),
        (vec![part("dp_1", "lost", json!("25.00"))], Ok(500)),
        (vec![part("dp_1", "lost", json!("31.00"))], Ok(0)),
        (
            vec![
                part("dp_1", "lost", json!("12.00")),
                part("dp_2", "lost", json!("8.00")),
                part("dp_3", "won", json!("5.00")),
            ],
            Ok(1000),
        ),
        (vec![part("dp_1", "won", Value::Null)], Ok(3000)),
        (vec![part("dp_1", "lost", Value::Null)], Err(Stop::Data)),
    ] {
        assert_eq!(paid(created(), reports).not_returned(), left);
    }
    // For whoever asks what the bank gave back.
    use payment::Coverage::{NotLost, Part, Whole};
    let lost = |id: &str, amount: &str| part(id, "lost", json!(amount));
    for (reports, covered) in [
        (vec![], NotLost),
        (vec![lost("dp_1", "30.00")], Whole),
        (vec![lost("dp_1", "29.99")], Part),
        (vec![lost("dp_1", "20.00"), lost("dp_2", "10.00")], Whole),
        (vec![part("dp_1", "won", json!("30.00"))], NotLost),
        (
            vec![
                lost("dp_1", "30.00"),
                part("dp_2", "under_review", json!("1.00")),
            ],
            NotLost,
        ),
    ] {
        let payment = paid(created(), reports);
        assert_eq!(payment.coverage("ord_1"), Ok(covered));
        assert_eq!(payment.coverage("ord_9"), Ok(NotLost));
    }
}

#[test]
fn an_order_is_refunded_in_full_once_all_it_can_be_refunded_went_back() {
    let returned = |order: &str, amount: &str, total: &str| {
        let payload = json!({
            "orderIds": [order],
            "amount": amount,
            "refundedAmount": total,
            "orderRefundAmounts": [{ "orderId": order, "amount": amount }],
        });
        fact(payment::REFUNDED, payload)
    };
    let first = [
        returned("ord_1", "19.99", "19.99"),
        returned("ord_1", "0.01", "20.00"),
    ];
    let mut payment = paid(created(), []);
    assert!(!payment.is_refunded_in_full("ord_1"));
    for (refund, whole) in first.iter().zip([false, true]) {
        payment
            .evolve(&refund.kind, refund.payload.as_object().unwrap())
            .unwrap();
        assert_eq!(payment.is_refunded_in_full("ord_1"), whole);
    }
    // Its other order kept its money, and one it does not know has none to give back.
    assert!(!payment.is_refunded_in_full("ord_2"));
    assert!(!payment.is_refunded_in_full("ord_9"));
    // Without caps each order can be refunded the whole payment.
    let open = with(created(), json!({ "orderRefundCaps": [] }));
    let part = paid(open.clone(), [returned("ord_1", "20.00", "20.00")]);
    assert!(!part.is_refunded_in_full("ord_1"));
    let whole = paid(open, [returned("ord_1", "30.00", "30.00")]);
    assert!(whole.is_refunded_in_full("ord_1"));
}

#[test]
fn a_refund_nobody_asked_for_here_is_recorded_once_by_its_reference() {
    let mut payment = paid(created(), []);
    let ids = orders(&["ord_1", "ord_2"]);
    let done = Completed {
        refund: None,
        orders: &ids,
        cents: 2500,
        credit: 0,
        reference: "re_1",
        status: "succeeded",
        at: AT,
    };
    assert_eq!((payment.left(), payment.returned_by_processor()), (3000, 0));
    let refunded = payment.refund(done).unwrap();
    let fact = next(&mut payment, refunded);
    assert_eq!(fact["refundId"], Value::Null);
    assert_eq!(
        fact["orderRefundAmounts"],
        json!([
            { "orderId": "ord_1", "amount": "20.00" },
            { "orderId": "ord_2", "amount": "5.00" },
        ])
    );
    assert_eq!(
        (payment.left(), payment.returned_by_processor()),
        (500, 2500)
    );
    assert!(payment.is_issued_as("re_1") && !payment.is_issued_as("re_2"));
    assert_eq!(payment.refund(done), Ok(None));
    // Another one that nobody asked for is not the same one.
    let rest = Completed {
        reference: "re_2",
        cents: 500,
        ..done
    };
    let spent = Completed {
        orders: &ids[..1],
        ..rest
    };
    assert_eq!(
        refused(payment.refund(spent)),
        "Refund amount cannot exceed the remaining refundable order amount."
    );
    // An order that has nothing left takes no part of it.
    let refunded = payment.refund(rest).unwrap();
    let fact = next(&mut payment, refunded);
    assert_eq!(
        fact["orderRefundAmounts"],
        json!([{ "orderId": "ord_2", "amount": "5.00" }])
    );
    assert_eq!(payment.status, Status::Refunded);
}

#[test]
fn a_payment_without_caps_holds_each_of_its_orders_to_all_of_it() {
    let payment = paid(with(created(), json!({ "orderRefundCaps": [] })), []);
    assert_eq!(payment.remaining(&orders(&["ord_2"]), "rfd_1"), 3000);
    assert_eq!(payment.remaining(&orders(&["ord_3"]), "rfd_1"), 0);
}

const IDS: &[&str] = &["ord_1"];

fn terms(ids: &[String]) -> Terms<'_> {
    Terms {
        refund: "rfd_1",
        payment: "pay_1",
        orders: ids,
        currency: "usd",
        reason: "Why.",
        processor: "stripe",
    }
}

#[test]
fn a_refund_is_asked_for_once_and_only_as_it_was() {
    let ids = orders(IDS);
    let asked = refund::request(None, terms(&ids), 500, None, AT).unwrap();
    let (kind, asked) = asked.unwrap();
    assert_eq!(kind, refund::REQUESTED);
    assert_eq!(
        asked,
        json!({
            "refundId": "rfd_1", "paymentId": "pay_1", "orderIds": ["ord_1"], "amount": "5.00",
            "currencyCode": "usd", "reason": "Why.", "processorName": "stripe", "requestedAt": AT,
        })
    );
    let refund = Refund::begun(asked.as_object().unwrap()).unwrap();
    let again = refund::request(Some(&refund), terms(&ids), 500, None, LATER);
    assert_eq!(again, Ok(None));
    let other = "Refund request does not match the existing refund.";
    let less = refund::request(Some(&refund), terms(&ids), 400, None, LATER);
    assert_eq!(refused(less), other);
    let why = Terms {
        reason: "Else.",
        ..terms(&ids)
    };
    assert_eq!(refused(refund.issued_for(why)), other);
    assert_eq!(refund.issued_for(terms(&ids)), Ok(()));

    let issued = refund.issue("re_1", "done", 500, LATER).unwrap().unwrap();
    assert_eq!(issued.0, refund::ISSUED);
    assert_eq!(
        issued.1,
        json!({
            "refundId": "rfd_1", "paymentId": "pay_1", "orderIds": ["ord_1"], "amount": "5.00",
            "currencyCode": "usd", "reason": "Why.", "processorName": "stripe",
            "processorRefundReference": "re_1", "processorStatus": "done",
            "balanceCreditRefundAmount": "5.00", "issuedAt": LATER,
        })
    );
    let history = [
        fact(refund::REQUESTED, asked),
        fact(refund::ISSUED, issued.1),
    ];
    let refund = refund::fold(&history).unwrap().unwrap();
    assert_eq!(refund.standing, Standing::Issued);
    assert_eq!(refund.issue("re_1", "done", 500, LATER), Ok(None));
}

fn release() -> Value {
    json!({
        "factSchemaVersion": 1,
        "supportRequestId": " sup_1 ",
        "remedyId": "rmd_1",
        "idempotencyKey": "key",
        "causationId": "evt_9",
        "policyVersion": "v3",
        "occurredAt": AT,
        "coverageId": "cov_1",
        "refundAmount": "12.00",
        "currencyCode": "USD",
        "allocation": {
            "sellerFundedAmount": "4.00", "platformFundedAmount": "8.00",
            "currencyCode": "usd", "fundingKind": "split",
        },
        "refundTrigger": "immediate",
    })
}

#[test]
fn a_released_refund_says_who_pays_for_it() {
    let read = |value: Value| Release::read(value.as_object().unwrap());
    let released = read(release()).unwrap();
    assert_eq!((&*released.request, released.cents), ("sup_1", 1200));
    let ids = orders(IDS);
    let asked = refund::request(None, terms(&ids), 1200, Some(&released), AT).unwrap();
    let (_, asked) = asked.unwrap();
    assert_eq!(
        asked["causation"],
        json!({
            "remedyId": "rmd_1", "coverageId": "cov_1",
            "allocation": {
                "sellerFundedAmount": "4.00", "platformFundedAmount": "8.00",
                "currencyCode": "usd", "fundingKind": "split",
            },
            "reasonCode": "platform-coverage-remedy-refund-released",
            "refundTrigger": "immediate", "refundTriggerEvidenceRef": "evt_9",
            "policyVersion": "v3",
        })
    );
    let refund = Refund::begun(asked.as_object().unwrap()).unwrap();
    let again = refund::request(Some(&refund), terms(&ids), 1200, Some(&released), LATER);
    assert_eq!(again, Ok(None));
    assert!(refund::request(Some(&refund), terms(&ids), 1200, None, LATER).is_err());

    for (more, why) in [
        (json!({ "factSchemaVersion": 2 }), "another version"),
        (
            json!({ "coverageId": null }),
            "platform money without its coverage",
        ),
        (
            json!({ "refundAmount": "12.01" }),
            "an amount that is not the allocation",
        ),
        (json!({ "refundTrigger": "whenever" }), "an unknown trigger"),
        (json!({ "remedyId": " " }), "no remedy"),
    ] {
        assert_eq!(read(with(release(), more)), Err(Stop::Poison), "{why}");
    }
    let held = Held {
        order: Some("ord_1"),
        refund: Some("rfd_support_1"),
        status: Some("processing"),
    };
    let told = json!({
        "support_request_id": "sup_1", "order_id": "ord_1", "remedy_id": "rmd_1",
        "coverage_id": "cov_1", "refund_amount": "12.00", "seller_funded_amount": "4.00",
        "platform_funded_amount": "8.00", "currency_code": "usd",
        "refund_id": "rfd_support_1", "effect_status": "processing", "reason": "Why.",
    });
    assert_eq!(released.not_made(held, "Why."), Ok(told.clone()));
    let nothing = json!({ "order_id": null, "refund_id": null, "effect_status": null });
    let unknown = released.not_made(Held::default(), "Why.");
    assert_eq!(unknown, Ok(with(told, nothing)));
    // A time the incumbent may read and this does not stalls.
    let soon = with(release(), json!({ "occurredAt": "soon" }));
    assert_eq!(read(soon), Err(Stop::Time));
}

#[test]
fn the_last_order_takes_what_rounding_left_of_the_fee() {
    let ids = orders(&["ord_1", "ord_2", "ord_3"]);
    let totals: Vec<_> = ids.iter().map(|id| (id.clone(), 1000)).collect();
    let share = |id: &str, totals: &[(String, i64)]| fee_share(id, &ids, totals, 100);
    assert_eq!(
        ["ord_1", "ord_2", "ord_3"].map(|id| share(id, &totals)),
        [33, 33, 34]
    );
    // An order whose total is not known has no part in it.
    assert_eq!(
        ["ord_1", "ord_2", "ord_3"].map(|id| share(id, &totals[..2])),
        [50, 50, 0]
    );
    assert_eq!(share("ord_1", &[]), 0);
    assert_eq!(fee_share("ord_1", &ids, &totals, 0), 0);
}

#[test]
fn what_is_left_of_an_order_is_its_cap_less_what_went_back() {
    let amounts = json!([{ "orderId": "ord_1", "amount": "5.00" }, { "orderId": 7 }, null]);
    let refunded = of_page(Some(&amounts));
    assert_eq!(refunded, [("ord_1".to_owned(), "5.00".to_owned())]);
    assert_eq!(of_capture(Some(&amounts)), Err(Stop::Data));
    assert_eq!(of_capture(None), Ok(Vec::new()));
    let caps = vec![("ord_1".to_owned(), "20.00".to_owned())];
    assert_eq!(remaining(&caps, &refunded, "ord_1", 9), Ok(1500));
    assert_eq!(remaining(&caps, &refunded, "ord_2", 9), Ok(0));
    assert_eq!(remaining(&Vec::new(), &refunded, "ord_1", 700), Ok(200));
    assert_eq!(remaining(&Vec::new(), &refunded, "ord_1", 300), Ok(0));
}

#[test]
fn a_refund_is_named_after_what_asks_for_it() {
    assert_eq!(cancelled_refund("ord_1").as_deref(), Ok("rfd_cancelled_1"));
    assert_eq!(support_refund(" sup_1").as_deref(), Ok("rfd_support_1"));
    assert_eq!(remedy_refund("rmd_1").as_deref(), Ok("rfd_1"));
    assert_eq!(remedy_run("rmd_1"), "rec_remedy_1");
    assert_eq!(cancelled_refund(" "), Err(Stop::Poison));
    assert_eq!(support_effect("sup_1"), "sre_1");
}

/// The incumbent's, whose line ends depend on the checkout.
pub(crate) fn plain(source: &str) -> String {
    source.replace("\r\n", "\n")
}

/// One space for each run of whitespace, so two layouts of a statement compare.
pub(crate) fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// FNV-1a, to notice when a text this was written from changes.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Where a part of a source begins and ends, and its hash.
type Pin = (&'static str, &'static str, u64);

/// These groups and their job must follow a change of any of these.
#[test]
fn what_this_was_written_from_has_not_changed() {
    let (from_start, to_end) = ("", "");
    let pins: &[(&str, &str, &[Pin])] = &[
        (
            "refund-effect-waits.ts",
            include_str!("../../refund-effect-waits.ts"),
            &[(
                from_start,
                "/** One refund effect whose decision has waited longer",
                0x411b_6b4a_4790_87c0,
            )],
        ),
        (
            "refund-effect-retry.ts",
            include_str!("../../refund-effect-retry.ts"),
            &[(
                "/** The code of a refund reservation that came before",
                to_end,
                0x6b28_2950_86a5_14da,
            )],
        ),
        (
            "order-cancellation-refund-effect-projection.ts",
            include_str!("../../ordering/order-cancellation-refund-effect-projection.ts"),
            &[(from_start, to_end, 0x6830_6946_2746_d55d)],
        ),
        (
            "support-refund-effect-projection.ts",
            include_str!("../../support/support-refund-effect-projection.ts"),
            &[(from_start, to_end, 0xed3b_0374_82df_079a)],
        ),
        (
            "refunds runtime.ts",
            include_str!("../../../api/runtime.ts"),
            &[
                (
                    "export async function prepareRefund(",
                    "export { refundEffectOperationKey };",
                    0x8e81_5b7f_3149_87d2,
                ),
                (
                    "    async issueRefund(",
                    "    async resumeParkedRefund(",
                    0xffcf_fd95_f4f1_74b2,
                ),
            ],
        ),
        (
            "refunds domain.ts",
            include_str!("../../../domain/domain.ts"),
            &[("export const decideRefund", to_end, 0xf175_4526_02a8_c2b4)],
        ),
        (
            "causation.ts",
            include_str!("../../../domain/causation.ts"),
            &[(from_start, to_end, 0x2776_a5a2_49f5_f9c8)],
        ),
        (
            "payments domain.ts",
            include_str!("../../../../payments/domain/domain.ts"),
            &[
                (
                    "function normalizeOrderMoneyAmounts(",
                    "export const decidePayment",
                    0xc257_3110_c117_2831,
                ),
                (
                    "    case \"RequestPaymentRefund\": {",
                    "    case \"RecordPaymentDispute\"",
                    0x9c7a_6d48_9114_2c35,
                ),
                (
                    "function disputeLifecycleStateFromProviderStatus(",
                    "function normalizePaymentDisputeEvidenceSummary(",
                    0x24da_0509_95e2_0216,
                ),
                ("export const evolvePayment", to_end, 0xa4e2_84f9_cbe8_8cdc),
            ],
        ),
        (
            "queries.ts",
            include_str!("../../../../payments/read-model/queries.ts"),
            &[
                (
                    "function mapOrderMoneyAmounts(",
                    "function mapPaymentCreationReservationRow(",
                    0xe7d0_20ca_5299_6e30,
                ),
                (
                    "export async function getCapturedPaymentByOrderId(",
                    "export async function findPaymentIdByProcessorReference(",
                    0xe076_de39_1268_0c53,
                ),
                (
                    "export async function enqueueWebhookProviderOperation(",
                    "export async function recordPaymentProviderOperationSucceeded(",
                    0x9645_2dcf_edfa_cfef,
                ),
            ],
        ),
        (
            "platform-coverage-facts.ts",
            include_str!("../../../../../../../contracts/event-core/platform-coverage-facts.ts"),
            &[(from_start, to_end, 0xc566_745b_ef96_8dfd)],
        ),
    ];
    let mut changed = Vec::new();
    for (name, source, parts) in pins {
        let source = plain(source);
        for (from, to, pinned) in *parts {
            let start = source
                .find(from)
                .unwrap_or_else(|| panic!("{name}: {from}"));
            let rest = &source[start..];
            let end = match to.is_empty() {
                true => rest.len(),
                false => rest.find(to).unwrap_or_else(|| panic!("{name}: {to}")),
            };
            let found = fnv(&rest[..end]);
            if found != *pinned {
                changed.push(format!("{name} from {from:?}: {found:#x}"));
            }
        }
    }
    assert!(changed.is_empty(), "{changed:#?}");
}

#[test]
fn the_subscriptions_are_the_incumbent_s() {
    let graph = include_str!("../../../../../tests/worker-graph.contract.json");
    let graph: Value = serde_json::from_str(graph).unwrap();
    let mut found = Vec::new();
    every(&graph, &mut found);
    for (replay, order) in [
        (CANCELLED_REPLAY, CANCELLED_ORDER),
        (CAPTURED_REPLAY, CAPTURED_ORDER),
        (REQUESTS_REPLAY, REQUESTS_ORDER),
        (LABELS_REPLAY, LABELS_ORDER),
    ] {
        let is_it = |of: &&&Data| of["checkpointKey"] == replay.checkpoint;
        let of = found.iter().find(is_it).unwrap();
        assert_eq!(of["subscriptionName"], replay.subscription);
        assert_eq!(of["projectionName"], replay.projection);
        assert_eq!(of["sourceContextName"], replay.source);
        assert_eq!(of["targetContextName"], replay.target);
        assert_eq!(of["subscriptionVersion"], replay.version);
        assert_eq!(of["handlerKind"], "projection");
        assert_eq!(of["checkpointBatchSize"], replay.checkpoint_stride.get());
        assert_eq!(of["order"], order);
        let mut kinds: Vec<_> = of["handlers"].as_object().unwrap().keys().collect();
        let mut ours = replay.event_types.to_vec();
        kinds.sort();
        ours.sort_unstable();
        assert_eq!(kinds, ours);
        assert_eq!(
            replay.lease,
            format!("projection-group:payments.{}", replay.projection)
        );
    }
    let context = include_str!("../../../../../context.json");
    for table in CANCELLATION_TABLES.iter().chain(SUPPORT_TABLES) {
        assert!(context.contains(&format!("\"{table}\"")), "{table}");
    }
}

/// Each member of the graph that has a checkpoint.
fn every<'a>(value: &'a Value, found: &mut Vec<&'a Data>) {
    match value {
        Value::Object(of) => {
            if of.contains_key("checkpointKey") && of.contains_key("handlers") {
                found.push(of);
            }
            of.values().for_each(|value| every(value, found));
        }
        Value::Array(items) => items.iter().for_each(|value| every(value, found)),
        _ => {}
    }
}

#[test]
fn what_the_processor_holds_is_known_one_refund_at_a_time() {
    let mut payment = paid(created(), []);
    let ids = orders(&["ord_1", "ord_2"]);
    // Nobody asked for the first two here. One of them has no reference on record.
    for (refund, reference, cents) in [
        (None, json!("re_1"), 500),
        (Some("rfd_0"), json!(null), 300),
    ] {
        let done = json!({
            "paymentId": "pay_1", "refundId": refund, "orderIds": ["ord_1"],
            "amount": money(cents).unwrap(), "refundedAmount": money(cents).unwrap(),
            "processorRefundReference": reference, "processorStatus": "succeeded", "refundedAt": AT,
        });
        payment
            .evolve(payment::REFUNDED, done.as_object().unwrap())
            .unwrap();
    }
    for (refund, cents, credit) in [("rfd_1", 200, "0.50"), ("rfd_2", 400, "0.00")] {
        let asked = json!({
            "paymentId": "pay_1", "refundId": refund, "orderIds": ids,
            "amount": money(cents).unwrap(), "balanceCreditRefundAmount": credit, "requestedAt": AT,
        });
        payment
            .evolve(payment::REFUND_REQUESTED, asked.as_object().unwrap())
            .unwrap();
    }
    assert_eq!(payment.processor_part("rfd_1"), Some(150));
    assert_eq!(payment.processor_part("rfd_0"), Some(300));
    assert_eq!(payment.processor_part("rfd_9"), None);

    let held = |reference: &'static str, refund: Option<&'static str>, cents| payment::Held {
        reference,
        refund,
        cents,
    };
    let first = held("re_1", None, 500);
    let second = held("re_2", Some("rfd_0"), 300);
    let asked = held("re_3", Some("rfd_1"), 150);
    for (held, is_known) in [
        (vec![], true),
        (vec![first, second, asked], true),
        (vec![asked, second, first], true),
        // A record answers for one refund, of its own amount.
        (vec![first, first], false),
        (vec![held("re_1", None, 501)], false),
        (vec![second, held("re_4", Some("rfd_0"), 300)], false),
        (vec![asked, held("re_4", Some("rfd_1"), 150)], false),
        (vec![held("re_3", Some("rfd_1"), 200)], false),
        // One that has a reference on record is known by that alone.
        (vec![held("re_9", None, 500)], false),
        // The refund that is resumed answers for nothing.
        (vec![held("re_3", Some("rfd_2"), 400)], false),
        (vec![held("re_9", Some("rfd_9"), 400)], false),
    ] {
        assert_eq!(payment.knows_all(&held, "rfd_2"), is_known, "{held:?}");
    }
}
