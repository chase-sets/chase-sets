//! What an event tells of a payment, and what Stripe is asked for to know the rest.
use super::*;
use crate::events::{Event, Happened, Money, read};

fn event(told: &str, object: Value) -> Value {
    json!({ "id": "evt_1", "type": told, "data": { "object": object } })
}

fn told(told: &str, object: Value) -> Event {
    read(&event(told, object)).unwrap().unwrap()
}

/// What an event comes to with these answers of Stripe's, and what Stripe was asked for.
async fn completed(told: &str, object: Value, replies: &[Value]) -> (Event, Vec<String>) {
    let raw = event(told, object);
    let event = read(&raw).unwrap().unwrap();
    let replies: Vec<_> = replies.iter().cloned().map(ok).collect();
    let ask = async |s: &Stripe| s.completed(event, &raw).await.unwrap();
    let (event, requests) = asking(&replies, ask).await;
    let paths = requests.iter().map(|request| parts(request).0.to_owned());
    (event, paths.collect())
}

#[test]
fn a_payment_that_ended_says_how_much_money_it_was() {
    let money = |cents, is_usd| Some(Money { cents, is_usd });
    let object = json!({
        "id": "x_1", "payment_status": "paid", "currency": "USD",
        "amount": 100, "amount_received": 200, "amount_total": 300,
    });
    for (kind, field, cents) in [
        ("payment_intent.succeeded", "amount_received", Some(200)),
        ("payment_intent.canceled", "amount", Some(100)),
        ("checkout.session.completed", "amount_total", Some(300)),
        (
            "checkout.session.async_payment_succeeded",
            "amount_total",
            Some(300),
        ),
        ("checkout.session.expired", "amount_total", None),
        ("payment_intent.processing", "amount", None),
        ("payment_intent.payment_failed", "amount", None),
    ] {
        let of = |field: &str, value: Value| {
            let mut object = object.clone();
            object[field] = value;
            told(kind, object).money
        };
        let Some(cents) = cents else {
            assert_eq!(of(field, json!(5)), None, "{kind}");
            continue;
        };
        assert_eq!(of("id", json!("x_1")), money(Some(cents), true), "{kind}");
        for other in [json!("eur"), Value::Null] {
            let told = of("currency", other);
            assert_eq!(told, money(Some(cents), false), "{kind}");
        }
        for none in [json!(0), json!(-1)] {
            assert_eq!(of(field, none), money(None, true), "{kind}");
        }
        for unnamed in [Value::Null, json!("300")] {
            assert_eq!(of(field, unnamed), None, "{kind}");
        }
    }
}

#[test]
fn an_event_says_what_happened_and_to_what() {
    for (kind, object, happened, at, status) in [
        (
            "payment_intent.processing",
            json!({ "id": " pi_1 ", "status": " processing " }),
            Happened::Authorized,
            Kind::Intent,
            "processing",
        ),
        (
            "payment_intent.succeeded",
            json!({ "id": "pi_1" }),
            Happened::Captured,
            Kind::Intent,
            "payment_intent.succeeded",
        ),
        (
            "payment_intent.canceled",
            json!({ "id": "pi_1", "status": " " }),
            Happened::Cancelled,
            Kind::Intent,
            "",
        ),
        (
            "payment_intent.payment_failed",
            json!({ "id": "pi_1", "status": "x" }),
            Happened::Failed,
            Kind::Intent,
            "x",
        ),
        (
            "checkout.session.completed",
            json!({ "id": "cs_1", "payment_status": " PAID ", "status": "x" }),
            Happened::Captured,
            Kind::Session,
            "PAID",
        ),
        (
            "checkout.session.completed",
            json!({ "id": "cs_1", "payment_status": "unpaid" }),
            Happened::Authorized,
            Kind::Session,
            "unpaid",
        ),
        (
            "checkout.session.completed",
            json!({ "id": "cs_1", "mode": "setup", "payment_status": "x" }),
            Happened::MethodSaved,
            Kind::Session,
            "x",
        ),
        (
            "checkout.session.async_payment_succeeded",
            json!({ "id": "cs_1", "payment_status": "unpaid" }),
            Happened::Captured,
            Kind::Session,
            "unpaid",
        ),
        (
            "checkout.session.async_payment_failed",
            json!({ "id": "cs_1", "status": "x" }),
            Happened::Failed,
            Kind::Session,
            "x",
        ),
        (
            "checkout.session.expired",
            json!({ "id": "cs_1", "status": "x" }),
            Happened::Cancelled,
            Kind::Session,
            "x",
        ),
        (
            "checkout.session.expired",
            json!({ "id": "cs_1", "mode": "setup", "payment_status": "no_payment_required" }),
            Happened::MethodNotSaved,
            Kind::Session,
            "expired",
        ),
        (
            "setup_intent.succeeded",
            json!({ "id": "seti_1", "status": "succeeded" }),
            Happened::MethodSaved,
            Kind::Intent,
            "succeeded",
        ),
        (
            "setup_intent.setup_failed",
            json!({ "id": "seti_1", "status": "x" }),
            Happened::MethodNotSaved,
            Kind::Intent,
            "x",
        ),
        (
            "payment_method.detached",
            json!({ "id": "pm_1" }),
            Happened::MethodDetached,
            Kind::Intent,
            "payment_method.detached",
        ),
        (
            "shared_payment.granted_token.used",
            json!({}),
            Happened::TokenUsed,
            Kind::Intent,
            "shared_payment.granted_token.used",
        ),
    ] {
        let event = told(kind, object);
        assert_eq!(
            (event.happened, event.kind, &*event.status),
            (happened, at, status),
            "{kind}"
        );
    }
}

#[test]
fn what_nobody_takes_in_is_nothing() {
    for (kind, object) in [
        ("payment_intent.succeeded", Value::Null),
        ("payment_intent.succeeded", json!("")),
        ("payment_intent.succeeded", json!({ "id": " " })),
        ("payment_intent.succeeded", json!([])),
        ("payment_intent.created", json!({ "id": "pi_1" })),
        ("charge.refunded", json!({ "id": "ch_1" })),
        (
            "radar.early_fraud_warning.created",
            json!({ "id": "issfr_1" }),
        ),
        ("review.opened", json!({ "charge": "ch_1" })),
    ] {
        assert_eq!(read(&event(kind, object)), Ok(None), "{kind}");
    }
    for object in [
        json!({ "id": 5 }),
        json!({ "id": "pi_1", "status": 5 }),
        json!({ "id": "pi_1", "metadata": { "payment_id": 5 } }),
    ] {
        let read = read(&event("payment_intent.succeeded", object));
        assert_eq!(read, Err(Error::Unreadable));
    }
}

#[test]
fn a_refund_and_a_dispute_say_how_much_and_why() {
    let refund = json!({
        "id": "re_1", "status": "failed", "charge": { "id": "ch_1" }, "amount": 1_250, "currency": "USD",
        "failure_reason": "insufficient_funds", "failure_balance_transaction": { "id": "txn_1" },
        "metadata": { "refund_id": "rfd_1", "order_ids": " ord_1, ,ord_2 ", "order_ids_truncated": "true" },
    });
    let event = told("refund.updated", refund);
    assert_eq!(
        (&*event.reference, event.object.as_deref()),
        ("ch_1", Some("re_1"))
    );
    assert_eq!(event.failure_code.as_deref(), Some("insufficient_funds"));
    let refund = event.refund.unwrap();
    assert_eq!((refund.amount, refund.total), (Some(1_250.0), None));
    assert_eq!(refund.orders, ["ord_1", "ord_2"]);
    assert!(refund.is_truncated && refund.is_usd);
    assert_eq!(refund.given_back.as_deref(), Some("txn_1"));

    let dispute = |kind: &str, status: &str, fees: Value| {
        let object = json!({ "id": "dp_1", "status": status, "payment_intent": "pi_1", "amount": 0, "balance_transactions": fees });
        let event = told(kind, object);
        let dispute = event.dispute.unwrap();
        (dispute.lifecycle, dispute.fee, dispute.amount)
    };
    let fees = json!([{ "fee": 1_500, "currency": "usd" }, { "fee": -500, "currency": "usd" }]);
    let created = "charge.dispute.created";
    assert_eq!(
        dispute(created, "needs_response", fees),
        ("created", Some(1_000), None)
    );
    for (transactions, withdrew) in [
        (json!([]), Some(false)),
        (json!([{ "amount": 0 }, { "amount": -0.0 }]), Some(false)),
        (json!([{ "amount": 0 }, { "amount": -1 }]), Some(true)),
        (json!([{ "amount": "0" }]), Some(true)),
        (json!([{}]), Some(true)),
        (json!(null), None),
        (json!({}), None),
    ] {
        let object = json!({ "id": "dp_1", "balance_transactions": transactions.clone() });
        let told = told(created, object).dispute.unwrap();
        assert_eq!(told.withdrew, withdrew, "{transactions}");
    }
    // Less than nothing is no fee.
    let back = json!([{ "fee": -500, "currency": "usd" }]);
    let object = json!({ "id": "dp_1", "balance_transactions": back });
    let less = self::event(created, object);
    assert_eq!(read(&less), Err(Error::Unreadable));
    let other = json!([{ "fee": 1_500, "currency": "eur" }]);
    assert_eq!(
        dispute("charge.dispute.updated", "Warning_Closed", other),
        ("won", None, None)
    );
    assert_eq!(
        dispute("charge.dispute.closed", "", json!([])),
        ("lost", Some(0), None)
    );
}

#[tokio::test]
async fn a_charge_says_which_payment_it_was_and_what_became_of_it() {
    let charge = json!({
        "id": "ch_1", "payment_intent": "pi_1", "disputed": true, "amount_refunded": 300,
        "metadata": { "payment_id": "pay_1" },
        "payment_method_details": { "card": { "three_d_secure": { "result": "authenticated" } } },
    });
    let warning = json!({ "id": "issfr_1", "charge": "ch_1", "actionable": false });
    let kind = "radar.early_fraud_warning.created";
    let (event, asked) = completed(kind, warning, std::slice::from_ref(&charge)).await;
    assert_eq!(asked, ["GET /v1/charges/ch_1"]);
    assert_eq!(
        (&*event.reference, event.payment.as_deref()),
        ("pi_1", Some("pay_1"))
    );
    assert_eq!(event.suspicion.unwrap().is_disputed, Some(true));

    let refund = json!({ "id": "re_1", "charge": "ch_1", "payment_intent": "pi_1" });
    let (event, _) = completed("refund.created", refund, std::slice::from_ref(&charge)).await;
    assert_eq!(event.refund.unwrap().total, Some(300.0));
    let whole =
        json!({ "id": "re_1", "charge": "ch_1", "payment_intent": "pi_1", "amount_refunded": 5 });
    assert_eq!(
        completed("refund.created", whole, &[]).await.0.payment,
        None
    );

    let dispute = json!({ "id": "dp_1", "charge": "ch_1" });
    let (event, _) = completed(
        "charge.dispute.created",
        dispute,
        std::slice::from_ref(&charge),
    )
    .await;
    assert_eq!((event.kind, &*event.reference), (Kind::Intent, "pi_1"));

    let paid = json!({ "id": "pi_1", "latest_charge": "ch_1", "metadata": { "saved_payment_consent_id": "con_1" } });
    let intent = json!({ "id": "pi_1", "payment_method": { "id": "pm_1" } });
    let method = json!({ "id": "pm_1", "type": "card", "customer": "cus_1", "card": { "brand": "visa", "last4": "4242", "fingerprint": "f" } });
    let (event, asked) =
        completed("payment_intent.succeeded", paid, &[charge, intent, method]).await;
    assert_eq!(
        asked,
        [
            "GET /v1/charges/ch_1",
            "GET /v1/payment_intents/pi_1",
            "GET /v1/payment_methods/pm_1"
        ]
    );
    assert_eq!(event.liability.unwrap().status, "shifted");
    assert_eq!(event.returned, Some(Returned::Some));
    let method = event.method.unwrap();
    assert_eq!(
        (&*method.label, method.is_attached),
        ("Visa ending in 4242", true)
    );
    assert_eq!(method.fingerprint.as_deref(), Some("f"));
}

#[tokio::test]
async fn a_method_is_kept_once_its_setup_has_succeeded_and_if_it_is_of_a_kind_that_is_kept() {
    let setup =
        |status: &str| json!({ "id": "seti_1", "status": status, "payment_method": "pm_1" });
    let event = json!({ "id": "cs_1", "mode": "setup", "setup_intent": "seti_1" });
    let kind = "checkout.session.completed";
    let bank =
        json!({ "id": "pm_1", "type": "us_bank_account", "us_bank_account": { "last4": "6789" } });
    let (saved, _) = completed(kind, event.clone(), &[setup("succeeded"), bank]).await;
    let method = saved.method.unwrap();
    assert_eq!(
        (method.category, &*method.label),
        ("bank-account", "Bank account ending in 6789")
    );
    assert!(!method.is_attached);
    let other = json!({ "id": "pm_1", "type": "cashapp" });
    let (saved, _) = completed(kind, event.clone(), &[setup("succeeded"), other]).await;
    assert_eq!(saved.method, None);
    let (saved, asked) = completed(kind, event, &[setup("requires_action")]).await;
    assert_eq!((saved.method, asked.len()), (None, 1));
}

#[tokio::test]
async fn a_buyer_who_could_not_prove_who_they_are_is_no_other_failure() {
    let failed = |code: &str| {
        json!({
            "id": "pi_1", "metadata": { "three_d_secure_requested": "any" }, "last_payment_error": { "code": code },
        })
    };
    let kind = "payment_intent.payment_failed";
    let (event, _) = completed(kind, failed("payment_intent_authentication_failure"), &[]).await;
    assert_eq!(event.liability.unwrap().status, "authentication-failed");
    let intent = json!({ "id": "pi_1" });
    let (event, asked) = completed(kind, failed("card_declined"), &[intent]).await;
    assert_eq!((event.liability, asked.len()), (None, 1));
}

#[tokio::test]
async fn reports_of_disputes_are_listed_to_the_end_or_five_pages_back() {
    let ask = async |s: &Stripe| s.dispute_reports(1_000, 2_000).await;
    let page = |ids: &[&str], more: Value| {
        let told: Vec<Value> = ids.iter().map(|id| json!({ "id": id })).collect();
        ok(json!({ "data": told, "has_more": more }))
    };
    let ids = |found: &Result<(Vec<Value>, bool), Error>| {
        let (found, is_all) = found.as_ref().unwrap();
        let ids: Vec<_> = found.iter().map(|one| one["id"].clone()).collect();
        (ids, *is_all)
    };
    let two = [
        page(&["evt_3", "evt_2"], json!(true)),
        page(&["evt_1"], json!(false)),
    ];
    let (found, requests) = asking(&two, ask).await;
    assert_eq!(
        ids(&found),
        (vec![json!("evt_3"), json!("evt_2"), json!("evt_1")], true)
    );
    let list = "GET /v1/events?limit=100&created%5Bgte%5D=1000&created%5Blte%5D=2000\
                &types%5B%5D=charge.dispute.created&types%5B%5D=charge.dispute.updated\
                &types%5B%5D=charge.dispute.closed";
    assert_eq!(parts(&requests[0]), (list, None, ""));
    assert_eq!(
        parts(&requests[1]),
        (&*format!("{list}&starting_after=evt_2"), None, "")
    );

    let endless: Vec<_> = (0..5)
        .map(|n| page(&[&format!("evt_{n}")], json!(true)))
        .collect();
    let (found, requests) = asking(&endless, ask).await;
    assert_eq!((ids(&found).0.len(), ids(&found).1), (5, false));
    assert_eq!(requests.len(), 5);

    let none = page(&[], json!(false));
    assert_eq!(asking(&[none], ask).await.0, Ok((Vec::new(), true)));
    for unclear in [
        page(&[], json!(true)),
        page(&["evt_1"], json!("false")),
        ok(json!({ "has_more": false })),
        ok(json!({ "data": {}, "has_more": false })),
        ok(json!([])),
        ok(json!("none")),
    ] {
        let (found, _) = asking(std::slice::from_ref(&unclear), ask).await;
        assert_eq!(found, Err(Error::Unreadable), "{unclear}");
    }
    let nameless = ok(json!({ "data": [{ "id": " " }], "has_more": true }));
    assert_eq!(asking(&[nameless], ask).await.0, Err(Error::Unreadable));
    let refused = reply("429 Too Many Requests", "{}");
    assert_eq!(asking(&[refused], ask).await.0, Err(Error::Refused(429)));
}
