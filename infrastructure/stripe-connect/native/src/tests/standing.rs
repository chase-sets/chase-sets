//! What a payment intent, a Checkout Session and a charge say of a payment.
use super::*;

#[tokio::test]
async fn a_payment_says_why_it_failed() {
    let message = "Your card was declined.";
    let error = json!({ "type": "card_error", "code": "card_declined", "message": message });
    let refused = json!({ "status": "requires_payment_method", "last_payment_error": error });
    let ask = async |s: &Stripe| s.standing("pi_1").await;
    let (payment, _) = asking(&[ok(intent(refused))], ask).await;
    let payment = payment.unwrap().unwrap();
    assert_eq!(payment.failure_code.as_deref(), Some("card_declined"));
    assert_eq!(payment.failure_message.as_deref(), Some(message));
}

fn session(more: Value) -> Value {
    let mut session = json!({
        "id": "cs_test_1",
        "object": "checkout.session",
        "status": "open",
        "payment_status": "unpaid",
        "amount_total": 2640,
        "currency": "usd",
        "payment_intent": null,
        "metadata": { "payment_id": "pay_1" },
    });
    let more = more.as_object().unwrap().clone();
    session.as_object_mut().unwrap().extend(more);
    session
}

#[tokio::test]
async fn a_checkout_session_stands_as_its_payment_does() {
    let error = json!({ "code": "card_declined" });
    let declined = json!({ "status": "requires_payment_method", "last_payment_error": error });
    let paid = json!({ "status": "complete", "payment_status": "paid" });
    let silent = json!({ "status": null, "payment_status": null });
    let expired = json!({ "status": "expired" });
    let complete = json!({ "status": "complete" });
    let processing = json!({ "status": "processing" });
    let canceled = json!({ "status": "canceled" });
    for (says, within, outcome, status) in [
        (json!({}), None, Outcome::Pending, "unpaid"),
        (paid.clone(), None, Outcome::Captured, "paid"),
        (paid, Some(json!({})), Outcome::Captured, "paid"),
        (json!({}), Some(json!({})), Outcome::Captured, "unpaid"),
        (
            expired,
            Some(declined.clone()),
            Outcome::Cancelled,
            "unpaid",
        ),
        (json!({}), Some(declined), Outcome::Failed, "unpaid"),
        (complete, Some(processing), Outcome::Authorized, "unpaid"),
        (
            silent.clone(),
            Some(canceled),
            Outcome::Cancelled,
            "canceled",
        ),
        (silent, None, Outcome::Unknown, "unknown"),
    ] {
        let mut body = session(says);
        let mut replies = Vec::new();
        // Until its payment intent has collected something, a session says what it is for.
        body["amount_total"] = json!(if within == Some(json!({})) { 1 } else { 2640 });
        if let Some(within) = within {
            body["payment_intent"] = json!("pi_1");
            replies.push(ok(intent(within)));
        }
        replies.insert(0, ok(body.clone()));
        let ask = async |s: &Stripe| s.standing("cs_test_1").await;
        let (standing, requests) = asking(&replies, ask).await;
        let standing = standing.unwrap().unwrap();
        assert_eq!(standing.kind, Kind::Session);
        assert_eq!(standing.reference, "cs_test_1");
        assert_eq!(standing.outcome, outcome, "{body}");
        assert_eq!(standing.status, status, "{body}");
        assert_eq!(standing.payment_id.as_deref(), Some("pay_1"));
        assert_eq!(standing.amount, Some(2640));
        assert_eq!(standing.currency.as_deref(), Some("usd"));
        let first = ("GET /v1/checkout/sessions/cs_test_1", None, "");
        assert_eq!(parts(&requests[0]), first);
        if let Some(request) = requests.get(1) {
            let second = ("GET /v1/payment_intents/pi_1", None, "");
            assert_eq!(parts(request), second);
        }
    }
    let ask = async |s: &Stripe| s.standing("cs_test_1").await;
    for other in [
        json!({ "id": "cs_test_2" }),
        json!({ "object": "payment_intent" }),
        json!({ "id": null }),
    ] {
        assert_eq!(asking(&[ok(session(other))], ask).await.0, Ok(None));
    }
    assert_eq!(asking(&[reply("200 OK", "<html>")], ask).await.0, Ok(None));
    // A session whose payment intent cannot be read has not been looked up.
    let half = [
        ok(session(json!({ "payment_intent": { "id": "pi_1" } }))),
        reply("500 Internal Server Error", "{}"),
    ];
    assert_eq!(asking(&half, ask).await.0, Err(Error::Refused(500)));
}

#[tokio::test]
async fn who_bears_a_dispute_is_read_from_the_last_charge() {
    let charge = |result: Value, more: Value| {
        let mut charge = json!({
            "id": "ch_1",
            "outcome": { "risk_level": "elevated" },
            "payment_method_details": { "card": { "three_d_secure": { "result": result } } },
        });
        let more = more.as_object().unwrap().clone();
        charge.as_object_mut().unwrap().extend(more);
        charge
    };
    let asked = |request: &str| {
        let kept = json!({ "payment_id": "pay_1", "three_d_secure_requested": request });
        json!({ "latest_charge": "ch_1", "metadata": kept })
    };
    let ask = async |s: &Stripe| s.standing("pi_1").await;
    let (any, automatic) = (Some("any"), Some("automatic"));
    for (request, result, requested, status) in [
        ("any", json!("authenticated"), any, "shifted"),
        ("", json!("attempt_acknowledged"), None, "attempted"),
        (
            "automatic",
            json!("failed"),
            automatic,
            "authentication-failed",
        ),
        ("any", json!("not_supported"), any, "not-shifted"),
        ("any", json!("processing_error"), any, "not-shifted"),
        ("any", json!("data_share_only"), any, "not-shifted"),
        ("any", json!("exempted"), any, "requested"),
        ("automatic", json!(null), automatic, "unknown"),
        ("never", json!("exempted"), None, "unknown"),
    ] {
        let bank = ok(charge(result.clone(), json!({})));
        let (standing, requests) = asking(&[ok(intent(asked(request))), bank], ask).await;
        let expected = Liability {
            requested,
            status,
            result: result.as_str().map(str::to_owned),
            risk: Some("elevated".into()),
        };
        let liability = standing.unwrap().unwrap().liability;
        assert_eq!(liability, Some(expected), "{request} {result}");
        assert_eq!(parts(&requests[1]), ("GET /v1/charges/ch_1", None, ""));
    }
    // The charge's own word goes before the payment's, and a charge that came whole is
    // not asked for.
    let own = json!({ "metadata": { "three_d_secure_requested": "automatic" } });
    let mut whole = asked("any");
    whole["latest_charge"] = charge(json!(null), own);
    let (standing, _) = asking(&[ok(intent(whole))], ask).await;
    let liability = standing.unwrap().unwrap().liability.unwrap();
    assert_eq!(liability.requested, Some("automatic"));
    // Nothing was asked of 3-D Secure and nothing came of it.
    let replies = [
        ok(intent(json!({ "latest_charge": "ch_1" }))),
        ok(charge(json!(null), json!({}))),
    ];
    let (standing, _) = asking(&replies, ask).await;
    assert_eq!(standing.unwrap().unwrap().liability, None);
    // Without the charge there is no whole answer.
    let failed = reply("500 Internal Server Error", "{}");
    let (standing, _) = asking(&[ok(intent(asked("any"))), failed], ask).await;
    assert_eq!(standing, Err(Error::Refused(500)));
}

#[tokio::test]
async fn what_was_returned_is_read_from_the_last_charge() {
    let ask = async |s: &Stripe| s.standing("pi_1").await;
    for (says, returned) in [
        (json!({}), None),
        (json!({ "amount_refunded": 0, "refunded": false }), None),
        (json!({ "amount_refunded": 1 }), Some(Returned::Some)),
        (
            json!({ "amount_refunded": 2640, "refunded": true }),
            Some(Returned::All),
        ),
        // Whatever was refunded, the bank decides on a dispute.
        (
            json!({ "refunded": true, "disputed": true }),
            Some(Returned::Some),
        ),
    ] {
        let mut charge = says.clone();
        charge["id"] = json!("ch_1");
        let named = ok(intent(json!({ "latest_charge": "ch_1" })));
        let whole = ok(intent(json!({ "latest_charge": charge })));
        for replies in [vec![named, ok(charge)], vec![whole]] {
            let (standing, _) = asking(&replies, ask).await;
            assert_eq!(standing.unwrap().unwrap().returned, returned, "{says}");
        }
    }
}

#[tokio::test]
async fn a_payment_is_closed_once_nobody_can_complete_it() {
    use Outcome::*;
    let error = json!({ "code": "card_declined" });
    let of = |status: &str| json!({ "status": status });
    let declined = json!({ "status": "requires_payment_method", "last_payment_error": error });
    let ask = async |s: &Stripe| s.closure("pi_1").await;
    for (says, outcome, closed, closable) in [
        (of("requires_payment_method"), Pending, false, true),
        (of("requires_confirmation"), Pending, false, true),
        (of("requires_action"), Pending, false, true),
        (declined.clone(), Failed, false, true),
        (of("processing"), Pending, false, false),
        (of("requires_capture"), Authorized, false, false),
        (of("succeeded"), Captured, false, false),
        (of("canceled"), Cancelled, true, false),
    ] {
        let (closure, requests) = asking(&[ok(intent(says.clone()))], ask).await;
        let closure = closure.unwrap().unwrap();
        assert_eq!(closure.payment.outcome, outcome, "{says}");
        assert_eq!(
            (closure.closed, closure.closable),
            (closed, closable),
            "{says}"
        );
        let first = ("GET /v1/payment_intents/pi_1", None, "");
        assert_eq!(parts(&requests[0]), first);
    }
    let waits = of("requires_payment_method");
    let ask = async |s: &Stripe| s.closure("cs_test_1").await;
    for (status, within, outcome, closed) in [
        ("open", None, Pending, false),
        ("open", Some(declined.clone()), Failed, false),
        ("expired", None, Cancelled, true),
        ("expired", Some(waits.clone()), Cancelled, true),
        ("expired", Some(of("processing")), Cancelled, false),
        ("expired", Some(of("succeeded")), Captured, false),
        ("complete", None, Authorized, false),
        ("complete", Some(of("processing")), Authorized, false),
        ("complete", Some(waits), Cancelled, true),
        // Its buyer's last try is why it failed, and there is no other.
        ("complete", Some(declined), Failed, true),
        ("complete", Some(of("canceled")), Cancelled, true),
    ] {
        let named = within.as_ref().map(|_| "pi_1");
        let body = json!({ "status": status, "payment_intent": named });
        let mut replies = vec![ok(session(body))];
        replies.extend(within.clone().map(|within| ok(intent(within))));
        let (closure, _) = asking(&replies, ask).await;
        let closure = closure.unwrap().unwrap();
        assert_eq!(closure.payment.outcome, outcome, "{status} {within:?}");
        assert_eq!(closure.closed, closed, "{status} {within:?}");
        assert_eq!(closure.closable, status == "open", "{status} {within:?}");
    }
    let other = ok(session(json!({ "id": "cs_test_2" })));
    assert_eq!(asking(&[other], ask).await.0, Ok(None));
    let ask = async |s: &Stripe| s.closure("pi_2").await;
    assert_eq!(asking(&[ok(intent(json!({})))], ask).await.0, Ok(None));
}

#[tokio::test]
async fn a_payment_is_ended_without_a_key_or_a_body() {
    let known = |kind, reference: &str, closable| Closure {
        closed: false,
        closable,
        payment: Payment {
            kind,
            reference: reference.into(),
            ..payment(&intent(json!({}))).unwrap().unwrap()
        },
    };
    for (kind, reference, path) in [
        (
            Kind::Session,
            "cs_test_1",
            "POST /v1/checkout/sessions/cs_test_1/expire",
        ),
        (Kind::Intent, "pi_1", "POST /v1/payment_intents/pi_1/cancel"),
    ] {
        let open = known(kind, reference, true);
        let close = async |s: &Stripe| s.close(&open).await;
        let (ended, requests) = asking(&[ok(json!({}))], close).await;
        assert_eq!(ended, Ok(()));
        assert_eq!(parts(&requests[0]), (path, None, ""));
        // One that cannot be ended is not asked for.
        let over = known(kind, reference, false);
        let close = async |s: &Stripe| s.close(&over).await;
        assert_eq!(asking(&[], close).await.0, Err(Error::Unreadable));
    }
}
