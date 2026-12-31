use super::*;
use crate::{
    refund::{Refund, Standing, Unmade, Wanted},
    replay,
};
use chase_sets_stripe::{
    payments::{Hidden, Kind},
    refunds::{NotMade, Refusal, Rejection},
};

/// When Stripe was first asked for the payment, and two times it was looked at since.
const ASKED: &str = "2026-12-24T12:00:00.000Z";
const AT: &str = "2026-12-24T12:20:00.000Z";
const LATER: &str = "2026-12-24T12:25:00.000Z";
const MINUTE: i64 = 60_000;

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.payment-pay_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: ASKED.into(),
        occurred_at: ASKED.into(),
        trace_id: None,
    }
}

fn with(mut value: Value, more: Value) -> Value {
    value.as_object_mut().unwrap().extend(object(more));
    value
}

fn without(mut value: Value, fields: &[&str]) -> Value {
    let known = value.as_object_mut().unwrap();
    known.retain(|field, _| !fields.contains(&field.as_str()));
    value
}

/// What is recorded of a payment however it is made.
fn facts() -> Value {
    json!({
        "paymentId": "pay_1",
        "buyerAccountId": "acc_1",
        "orderIds": ["ord_1", "ord_2"],
        "orderRefundCaps": [{ "orderId": "ord_1", "amount": "26.03" }],
        "amount": "26.03",
        "balanceCreditAmount": "5.00",
        "processorAmount": "21.03",
        "marketplaceSalesFeeAmount": "1.00",
        "authenticityFeeAmount": "0.50",
        "marketplaceCheckoutFeeAmount": "1.03",
        "marketplaceCheckoutFeePolicyVersion": "v1",
        "marketplaceCheckoutFeeQuoteFingerprint": "fp_1",
        "paymentMethodCategory": "card",
        "savedCheckoutInstrumentId": null,
        "sellerNetAmount": "24.00",
        "sellerPayoutAmount": "24.50",
        "sellerPayouts": [{ "orderId": "ord_1", "sellerPayoutAmount": "24.50" }],
        "currencyCode": "usd",
        "processorName": "stripe",
        "sourceContext": "checkout",
        "sourceReferenceId": "chk_1",
        "threeDSecureRequest": "any",
        "threeDSecureReasonCodes": ["high-payment-amount", "manual-payout-review"],
        "createdAt": ASKED,
    })
}

/// How Stripe was to be asked for it.
fn attempt(branch: &str) -> Value {
    json!({
        "branch": branch,
        "operationKey": "payments:payment:pay_1:create",
        "idempotencyKey": "payments:payment:pay_1:create",
        "wireKey": "payments:payment:pay_1:create",
        "providerRequestedAt": ASKED,
        "window": null,
        "journalDeadline": null,
        "providerRequestDigest": "digest",
        "recipe": {
            "returnTarget": "guest",
            "publicOrigin": "https://shop.example.test",
            "providerCustomerReference": "cus_1",
            "saveConsentId": "spc_1",
            "ipCollected": true,
            "userAgentCollected": false,
            "savedInstrument": null,
            "marketplaceRiskMetadata": {
                "seller_account_ids": "acc_2,acc_3",
                "seller_account_count": 2,
                "max_seller_order_amount": "24.50",
                "high_dollar_order": false,
                "fulfillment_required": true,
                "unknown": null,
            },
        },
    })
}

fn session(reference: &str) -> Value {
    json!({
        "processorPaymentKind": "checkout-session",
        "processorPaymentReference": reference,
        "processorClientSecret": "cs_secret",
        "processorRedirectUrl": null,
        "processorStatus": "open",
    })
}

fn recorded(branch: &str) -> Fact {
    fact(RECORDED, with(facts(), attempt(branch)))
}

/// One recorded when Stripe had made it, as they all were before `RECORDED`.
fn created() -> Fact {
    fact(CREATED, with(facts(), session("cs_1")))
}

fn attached() -> Fact {
    let own = json!({ "paymentId": "pay_1", "attachedAt": ASKED });
    fact(ATTACHED, with(session("cs_1"), own))
}

fn rejected(reference: Value) -> Fact {
    let rejected = json!({
        "paymentId": "pay_1",
        "proof": "provider-rejection",
        "processorPaymentReference": reference,
        "rejectedAt": ASKED,
    });
    fact(REJECTED, rejected)
}

/// What became of it, of which only the kind matters here.
fn then(kind: &str) -> Fact {
    fact(
        kind,
        json!({ "paymentId": "pay_1", "failureCode": "card_declined" }),
    )
}

fn read(history: impl IntoIterator<Item = Fact>) -> Payment {
    let history: Vec<_> = history.into_iter().collect();
    Payment::read(&history).unwrap().unwrap()
}

fn refused(history: impl IntoIterator<Item = Fact>) -> &'static str {
    let history: Vec<_> = history.into_iter().collect();
    Payment::read(&history).unwrap_err().words
}

fn seen(outcome: Outcome) -> payments::Payment {
    payments::Payment {
        kind: Kind::Session,
        reference: "cs_1".into(),
        outcome,
        status: "said".into(),
        payment_id: Some("pay_1".into()),
        amount: Some(2103),
        currency: Some("usd".into()),
        failure_code: None,
        failure_message: None,
        redirect_url: None,
        client_secret: Some(Hidden("cs_secret".into())),
        declined: false,
        liability: None,
        returned: None,
    }
}

fn decided(payment: &mut Payment) -> Vec<Event> {
    std::mem::take(&mut payment.decided)
}

fn kinds(payment: &mut Payment) -> Vec<&'static str> {
    let decided = decided(payment);
    decided.into_iter().map(|(kind, _)| kind).collect()
}

#[test]
fn a_payment_stands_where_its_facts_leave_it() {
    use Status::*;
    let session = Some("cs_1");
    for (history, status, reference, captured) in [
        (
            vec![recorded("checkout-session")],
            ProviderPending,
            None,
            false,
        ),
        (vec![created()], PendingConfirmation, session, false),
        (
            vec![recorded("checkout-session"), attached(), created()],
            PendingConfirmation,
            session,
            false,
        ),
        (
            vec![recorded("saved"), rejected(json!("pi_1"))],
            Failed,
            Some("pi_1"),
            false,
        ),
        (
            vec![recorded("saved"), rejected(Value::Null)],
            Failed,
            None,
            false,
        ),
        (
            vec![created(), then(AUTHORIZED)],
            PendingConfirmation,
            session,
            false,
        ),
        (vec![created(), then(CAPTURED)], Captured, session, true),
        (vec![created(), then(FAILED)], Failed, session, false),
        (vec![created(), then(CANCELLED)], Cancelled, session, false),
        (
            vec![created(), then(CAPTURED), then(REFUNDED)],
            Refunded,
            session,
            true,
        ),
        (
            vec![created(), then(CAPTURED), then(DISPUTED)],
            Disputed,
            session,
            true,
        ),
        // The money came in, whatever is recorded after it.
        (
            vec![created(), then(CAPTURED), then(REFUNDED), then(FAILED)],
            Failed,
            session,
            true,
        ),
    ] {
        let named: Vec<_> = history.iter().map(|fact| fact.kind.clone()).collect();
        let payment = read(history);
        assert_eq!(payment.status, status, "{named:?}");
        assert_eq!(payment.reference(), reference, "{named:?}");
        assert_eq!(payment.captured(), captured, "{named:?}");
    }
    for kind in OTHERS {
        let payment = read([created(), then(kind)]);
        assert_eq!(payment, read([created()]), "{kind}");
    }
    assert_eq!(Payment::read(&[]), Ok(None));
    let payment = read([created()]);
    assert!(payment.pays("ord_2", "acc_1"));
    assert!(!payment.pays("ord_3", "acc_1") && !payment.pays("ord_2", "acc_2"));
    assert!(!payment.by_credit());
}

#[test]
fn facts_that_make_no_payment_are_refused() {
    let open = || recorded("checkout-session");
    let twice = "Payment creation history has a duplicate root.";
    let attachment = "Unexpected Payment attachment.";
    let rejection = "Unexpected Payment rejection.";
    let unreadable = "Payment reconciliation command failed.";
    let other = |mut fact: Fact| {
        fact.payload["paymentId"] = "pay_2".into();
        fact
    };
    for (history, words) in [
        (vec![then(CAPTURED)], "Payment must be created first."),
        (vec![open(), open()], twice),
        (vec![open(), created()], twice),
        (vec![created(), created()], twice),
        (vec![open(), attached(), created(), open()], twice),
        (vec![open(), attached(), attached()], attachment),
        (vec![created(), attached()], attachment),
        (vec![open(), other(attached())], attachment),
        (vec![open(), attached(), rejected(Value::Null)], rejection),
        (vec![open(), other(rejected(Value::Null))], rejection),
        (vec![recorded("wire")], unreadable),
        (vec![created(), then("payments.payment-lost")], unreadable),
        (vec![created(), fact(CAPTURED, json!([]))], unreadable),
    ] {
        assert_eq!(refused(history), words);
    }
    let mut incomplete = created();
    incomplete.payload["sellerNetAmount"] = Value::Null;
    let words = "Payment creation is still in progress.";
    assert_eq!(refused([incomplete]), words);
}

#[test]
fn what_is_not_the_payment_says_nothing_of_it() {
    let payment = read([created()]);
    let own = || seen(Outcome::Captured);
    assert_eq!(payment.mismatch(&own()), None);
    // Stripe does not always keep the id.
    let nameless = payments::Payment {
        payment_id: None,
        ..own()
    };
    assert_eq!(payment.mismatch(&nameless), None);
    for (other, code) in [
        (
            payments::Payment {
                reference: "cs_2".into(),
                ..own()
            },
            "reference-mismatch",
        ),
        (
            payments::Payment {
                payment_id: Some("pay_2".into()),
                ..own()
            },
            "payment-mismatch",
        ),
    ] {
        let mismatch = payment.mismatch(&other).unwrap();
        assert_eq!(mismatch.code, code);
    }
    let mut elsewhere = created();
    elsewhere.payload["processorName"] = "adyen".into();
    let mismatch = read([elsewhere]).mismatch(&own()).unwrap();
    assert_eq!(mismatch.code, "processor-mismatch");
}

#[test]
fn a_cancellation_counts_unless_it_names_other_money() {
    let payment = read([created()]);
    for (amount, currency, other) in [
        (Some(2103), Some("usd"), false),
        (Some(2103), Some("USD"), false),
        (Some(2102), Some("usd"), true),
        (Some(2103), Some("eur"), true),
        (Some(2103), None, true),
        (None, Some("eur"), false),
        (Some(0), Some("usd"), false),
    ] {
        let seen = payments::Payment {
            amount,
            currency: currency.map(str::to_owned),
            ..seen(Outcome::Cancelled)
        };
        let code = other.then_some("cancellation-mismatch");
        let mismatch = payment.amount_mismatch(&seen).map(|why| why.code);
        assert_eq!(mismatch, code, "{amount:?} {currency:?}");
        assert_eq!(payment.other_money(&seen), other);
    }
    // What was returned is not looked at in the answer to the request that made it.
    let returned = payments::Payment {
        returned: Some(Returned::All),
        ..seen(Outcome::Captured)
    };
    assert!(!payment.other_money(&returned));
}

#[test]
fn only_a_whole_capture_whose_money_is_still_there_is_recorded() {
    let payment = read([created()]);
    let own = || seen(Outcome::Captured);
    let amount = |amount| payments::Payment { amount, ..own() };
    let currency = |currency: Option<&str>| payments::Payment {
        currency: currency.map(str::to_owned),
        ..own()
    };
    let returned = |of| payments::Payment {
        returned: Some(of),
        ..own()
    };
    for (seen, code) in [
        (own(), None),
        (currency(Some("USD")), None),
        (currency(Some("eur")), Some("capture-mismatch")),
        (currency(None), Some("capture-mismatch")),
        (amount(Some(2102)), Some("capture-mismatch")),
        (amount(None), Some("capture-mismatch")),
        (returned(Returned::Some), Some("capture-returned")),
        (returned(Returned::All), Some("capture-returned")),
    ] {
        let mismatch = payment.amount_mismatch(&seen).map(|why| why.code);
        assert_eq!(mismatch, code, "{:?}", (seen.amount, seen.returned));
        assert_eq!(payment.mismatch(&seen), None);
        // One that failed is not compared.
        let open = payments::Payment {
            outcome: Outcome::Failed,
            ..seen
        };
        assert_eq!(payment.amount_mismatch(&open), None);
    }
    // What is returned of a recorded one has its own facts.
    let paid = read([created(), then(CAPTURED)]);
    assert_eq!(paid.amount_mismatch(&returned(Returned::All)), None);
    // An amount this does not read is nobody's.
    let mut odd = created();
    odd.payload["processorAmount"] = "21.030".into();
    let mismatch = read([odd]).amount_mismatch(&own()).unwrap();
    assert_eq!(mismatch.code, "capture-mismatch");

    // It failed here, and Stripe gave back all it collected after that.
    let failed = read([created(), then(FAILED)]);
    let all = returned(Returned::All);
    assert!(failed.nothing_left(&all) && !payment.nothing_left(&all));
    assert!(!failed.nothing_left(&own()) && !failed.nothing_left(&returned(Returned::Some)));
    let another = payments::Payment {
        payment_id: Some("pay_2".into()),
        ..all.clone()
    };
    let pending = payments::Payment {
        outcome: Outcome::Pending,
        ..all
    };
    assert!(!failed.nothing_left(&another) && !failed.nothing_left(&pending));
}

#[test]
fn a_payment_that_failed_is_captured_after_all_only_if_nothing_was_given_back() {
    let without_credit = |mut fact: Fact| {
        fact.payload["balanceCreditAmount"] = "0.00".into();
        fact
    };
    let captured = |history: Vec<Fact>| {
        let mut payment = read(history);
        let said = payment.record(&seen(Outcome::Captured), AT);
        said.map(|_| kinds(&mut payment)).map_err(|why| why.code)
    };
    let failed = || then(FAILED);
    let paid = Ok(vec![CAPTURED]);
    assert_eq!(captured(vec![without_credit(created()), failed()]), paid);
    // One recorded before payments had wallet credit.
    let mut old = created();
    old.payload = without(old.payload, &["balanceCreditAmount"]);
    assert_eq!(captured(vec![old, failed()]), paid);

    assert_eq!(captured(vec![created(), failed()]), Err("credit-returned"));
    let twice = [CAPTURED, REFUNDED, FAILED].map(then);
    let twice = std::iter::once(without_credit(created())).chain(twice);
    assert_eq!(captured(twice.collect()), Err("already-captured"));
    let refused = without_credit(recorded("saved"));
    let refused = vec![refused, rejected(json!("pi_1"))];
    assert_eq!(captured(refused), Err("never-accepted"));
}

#[test]
fn what_stripe_says_is_recorded_once_and_against_how_the_payment_stands() {
    use Outcome::*;
    let after = |more: &[&str]| {
        let more = more.iter().map(|kind| then(kind));
        std::iter::once(created()).chain(more).collect::<Vec<_>>()
    };
    let waits = Ok(Some("still-pending"));
    for (history, outcome, events, result) in [
        (after(&[]), Pending, vec![], waits),
        (after(&[]), Unknown, vec![], waits),
        (after(&[]), Authorized, vec![AUTHORIZED], Ok(None)),
        (after(&[]), Captured, vec![CAPTURED], Ok(None)),
        (after(&[]), Failed, vec![FAILED], Ok(None)),
        (after(&[]), Cancelled, vec![CANCELLED], Ok(None)),
        (after(&[AUTHORIZED]), Authorized, vec![], Ok(None)),
        (after(&[AUTHORIZED]), Captured, vec![CAPTURED], Ok(None)),
        (after(&[CAPTURED]), Captured, vec![], Ok(None)),
        (after(&[CAPTURED]), Authorized, vec![], Ok(None)),
        (after(&[CAPTURED]), Pending, vec![], Ok(None)),
        (
            after(&[CAPTURED]),
            Failed,
            vec![],
            Err("failed-after-capture"),
        ),
        (
            after(&[CAPTURED]),
            Cancelled,
            vec![],
            Err("cancelled-after-capture"),
        ),
        (after(&[FAILED]), Failed, vec![], Ok(None)),
        (after(&[FAILED]), Pending, vec![], Ok(None)),
        (after(&[FAILED]), Authorized, vec![AUTHORIZED], Ok(None)),
        (after(&[FAILED]), Cancelled, vec![CANCELLED], Ok(None)),
        (after(&[FAILED]), Captured, vec![], Err("credit-returned")),
        (after(&[CANCELLED]), Cancelled, vec![], Ok(None)),
        (after(&[CANCELLED]), Authorized, vec![], Ok(None)),
        (
            after(&[CANCELLED]),
            Failed,
            vec![],
            Err("failed-after-cancel"),
        ),
        (
            after(&[CANCELLED]),
            Captured,
            vec![],
            Err("captured-after-cancel"),
        ),
        (
            after(&[CAPTURED, REFUNDED]),
            Captured,
            vec![],
            Err("captured-after-refund"),
        ),
        (
            after(&[CAPTURED, DISPUTED]),
            Captured,
            vec![],
            Err("captured-after-dispute"),
        ),
        // Nothing that was captured is recorded as failed.
        (
            after(&[CAPTURED, REFUNDED]),
            Failed,
            vec![],
            Err("failed-after-capture"),
        ),
        (
            after(&[CAPTURED, DISPUTED]),
            Failed,
            vec![],
            Err("failed-after-capture"),
        ),
        (
            vec![recorded("saved")],
            Captured,
            vec![],
            Err("payment-not-attached"),
        ),
        (
            vec![recorded("saved")],
            Cancelled,
            vec![],
            Err("payment-not-attached"),
        ),
    ] {
        let mut payment = read(history);
        let before = payment.status;
        let said = payment.record(&seen(outcome), AT);
        let said = said.map(|left| left.map(|left| left.code));
        assert_eq!(
            said.map_err(|left| left.code),
            result,
            "{outcome:?} {before:?}"
        );
        assert_eq!(kinds(&mut payment), events, "{outcome:?} {before:?}");
    }
}

#[test]
fn a_capture_and_a_failure_repeat_what_was_recorded_of_the_payment() {
    let repeated = without(
        with(
            facts(),
            json!({ "processorPaymentReference": "cs_1", "processorStatus": "said" }),
        ),
        &[
            "orderRefundCaps",
            "savedCheckoutInstrumentId",
            "sourceReferenceId",
            "threeDSecureRequest",
            "threeDSecureReasonCodes",
            "createdAt",
        ],
    );
    let mut payment = read([created()]);
    payment.record(&seen(Outcome::Captured), AT).unwrap();
    let captured = with(repeated.clone(), json!({ "capturedAt": AT }));
    assert_eq!(decided(&mut payment), [(CAPTURED, captured)]);

    let mut payment = read([created()]);
    let failed = payments::Payment {
        failure_code: Some("card_declined".into()),
        ..seen(Outcome::Failed)
    };
    payment.record(&failed, AT).unwrap();
    let more = json!({
        "failureCode": "card_declined", "failureMessage": null, "failedAt": AT,
    });
    let known = without(repeated, &["authenticityFeeAmount", "sourceContext"]);
    assert_eq!(decided(&mut payment), [(FAILED, with(known, more))]);

    let mut payment = read([created()]);
    payment.record(&seen(Outcome::Authorized), AT).unwrap();
    payment.record(&seen(Outcome::Cancelled), LATER).unwrap();
    let authorized = json!({
        "paymentId": "pay_1", "processorStatus": "said", "authorizedAt": AT,
    });
    let cancelled = json!({ "paymentId": "pay_1", "cancelledAt": LATER });
    let events = [(AUTHORIZED, authorized), (CANCELLED, cancelled)];
    assert_eq!(decided(&mut payment), events);

    // One recorded before some of these were.
    let mut old = created();
    old.payload = without(
        old.payload,
        &[
            "balanceCreditAmount",
            "authenticityFeeAmount",
            "marketplaceCheckoutFeePolicyVersion",
            "marketplaceCheckoutFeeQuoteFingerprint",
            "paymentMethodCategory",
            "sellerPayoutAmount",
            "sellerPayouts",
            "sourceContext",
        ],
    );
    let mut payment = read([old]);
    payment.record(&seen(Outcome::Captured), AT).unwrap();
    let (_, captured) = decided(&mut payment).remove(0);
    assert_eq!(captured.get("balanceCreditAmount"), None);
    assert_eq!(captured["authenticityFeeAmount"], "0.00");
    assert_eq!(captured["sellerPayoutAmount"], "24.00");
    assert_eq!(captured["sellerPayouts"], json!([]));
    for field in [
        "marketplaceCheckoutFeePolicyVersion",
        "marketplaceCheckoutFeeQuoteFingerprint",
        "paymentMethodCategory",
        "sourceContext",
    ] {
        assert_eq!(captured.get(field), Some(&Value::Null), "{field}");
    }
}

#[test]
fn who_bears_a_dispute_is_recorded_when_it_changes() {
    let borne = |status, risk: &str| payments::Payment {
        liability: Some(Liability {
            requested: Some("any"),
            status,
            result: Some("authenticated".into()),
            risk: Some(risk.into()),
        }),
        ..seen(Outcome::Failed)
    };
    let recorded = |status: &str, risk: &str, at: &str| {
        json!({
            "paymentId": "pay_1", "orderIds": ["ord_1", "ord_2"], "buyerAccountId": "acc_1",
            "processorName": "stripe", "processorPaymentReference": "cs_1",
            "providerEventId": format!("cs_1:said:{at}"), "threeDSecureRequested": "any",
            "status": status, "authenticationResult": "authenticated",
            "radarRiskLevel": risk, "recordedAt": at,
        })
    };
    let mut payment = read([created()]);
    payment.record(&borne("shifted", "normal"), AT).unwrap();
    let mut events = decided(&mut payment);
    assert_eq!(events.remove(0).0, FAILED);
    assert_eq!(
        events,
        [(LIABILITY_RECORDED, recorded("shifted", "normal", AT))]
    );
    // The same is not recorded twice.
    payment.record(&borne("shifted", "normal"), LATER).unwrap();
    assert_eq!(decided(&mut payment), []);
    payment.record(&borne("shifted", "highest"), LATER).unwrap();
    let changed = (LIABILITY_RECORDED, recorded("shifted", "highest", LATER));
    assert_eq!(decided(&mut payment), [changed]);
    // Nor what a webhook recorded, as long as it is the last word.
    let mut told = recorded("shifted", "normal", AT);
    told["providerEventId"] = "evt_9".into();
    let mut payment = read([created(), then(FAILED), fact(LIABILITY_RECORDED, told)]);
    payment.record(&borne("shifted", "normal"), AT).unwrap();
    assert_eq!(decided(&mut payment), []);
    payment.record(&borne("not-shifted", "normal"), AT).unwrap();
    assert_eq!(kinds(&mut payment), [LIABILITY_RECORDED]);
}

#[test]
fn what_stripe_made_is_published_without_how_it_was_asked_for() {
    let made = |outcome| payments::Payment {
        redirect_url: Some(Hidden("https://stripe.example.test/pay".into())),
        status: "open".into(),
        ..seen(outcome)
    };
    let provider = with(
        session("cs_1"),
        json!({ "processorRedirectUrl": "https://stripe.example.test/pay" }),
    );
    for (outcome, last) in [
        (Outcome::Pending, None),
        (Outcome::Authorized, Some(AUTHORIZED)),
        (Outcome::Captured, Some(CAPTURED)),
        (Outcome::Failed, Some(FAILED)),
        (Outcome::Cancelled, Some(CANCELLED)),
    ] {
        let mut payment = read([recorded("checkout-session")]);
        payment.attach(&made(outcome), AT).unwrap();
        let mut events = decided(&mut payment);
        let own = json!({ "paymentId": "pay_1", "attachedAt": AT });
        assert_eq!(events.remove(0), (ATTACHED, with(provider.clone(), own)));
        // It is created when it was recorded, not when Stripe answered.
        assert_eq!(events.remove(0), (CREATED, with(facts(), provider.clone())));
        let rest: Vec<_> = events.iter().map(|(kind, _)| *kind).collect();
        assert_eq!(rest, Vec::from_iter(last));
        assert_eq!(payment.reference(), Some("cs_1"));
        let again = payment.attach(&made(outcome), LATER).unwrap_err();
        assert_eq!(again.words, "Payment creation is not pending.");
    }
}

#[test]
fn a_payment_by_credit_alone_is_captured_as_it_is_made() {
    let mut payment = read([recorded("balance")]);
    payment.attach_credit(AT).unwrap();
    let credit = json!({
        "processorPaymentKind": "balance-credit",
        "processorPaymentReference": "balance-credit:pay_1",
        "processorClientSecret": null,
        "processorRedirectUrl": null,
        "processorStatus": "balance-credit-captured",
    });
    let events = decided(&mut payment);
    let own = json!({ "paymentId": "pay_1", "attachedAt": AT });
    assert_eq!(events[0], (ATTACHED, with(credit.clone(), own)));
    assert_eq!(events[1], (CREATED, with(facts(), credit)));
    assert_eq!((events[2].0, events.len()), (CAPTURED, 3));
    assert_eq!(events[2].1["processorStatus"], "balance-credit-captured");
    assert!(payment.by_credit() && payment.captured());
}

#[test]
fn what_was_declined_or_never_sent_leaves_no_payment() {
    for (branch, reference, proof) in [
        ("saved", Some("pi_1"), "provider-rejection"),
        ("buyer-inline", None, "local-preflight"),
    ] {
        let mut payment = read([recorded(branch)]);
        payment.reject(reference, AT).unwrap();
        let rejected = json!({
            "paymentId": "pay_1", "proof": proof,
            "processorPaymentReference": reference, "rejectedAt": AT,
        });
        assert_eq!(decided(&mut payment), [(REJECTED, rejected)]);
        assert!(payment.rejected());
        assert_eq!(payment.credit(), Ok(Credit::Release));
        let again = payment.reject(reference, AT).unwrap_err();
        assert_eq!(again.code, "creation-not-pending");
    }
    // Stripe called the request invalid, and kept nothing of it.
    let mut payment = read([recorded("saved")]);
    payment.reject_invalid(AT).unwrap();
    let rejected = json!({
        "paymentId": "pay_1", "proof": "provider-rejection",
        "processorPaymentReference": null, "rejectedAt": AT,
    });
    assert_eq!(decided(&mut payment), [(REJECTED, rejected)]);
    assert_eq!(payment.credit(), Ok(Credit::Release));
    let again = payment.reject_invalid(AT).unwrap_err();
    assert_eq!(again.code, "creation-not-pending");
    // One that Stripe made and declined later was a payment.
    assert!(!read([created(), then(FAILED)]).rejected());
}

#[test]
fn the_credit_of_a_payment_ends_as_the_payment_does() {
    let open = || vec![recorded("saved"), attached(), created()];
    let after = |more: &[&str]| {
        let more = more.iter().map(|kind| then(kind));
        open().into_iter().chain(more).collect::<Vec<_>>()
    };
    let credit_of = |history: &[Fact]| Payment::read(history).unwrap().unwrap().credit();
    for (mut history, credit) in [
        (
            vec![recorded("saved"), rejected(json!("pi_1"))],
            Credit::Release,
        ),
        (open(), Credit::Expire),
        (after(&[AUTHORIZED]), Credit::Expire),
        (after(&[CAPTURED]), Credit::Ended("payment-captured")),
        (
            after(&[CAPTURED, REFUNDED]),
            Credit::Ended("payment-captured"),
        ),
        (after(&[FAILED]), Credit::Ended("payment-failed")),
        (after(&[CANCELLED]), Credit::Ended("payment-cancelled")),
        // Nobody writes this, so nobody knows what it needs.
        (after(&[REFUNDED]), Credit::Unclear),
    ] {
        let named: Vec<_> = history.iter().map(|fact| fact.kind.clone()).collect();
        assert_eq!(credit_of(&history), Ok(credit), "{named:?}");
        history[0].payload["balanceCreditAmount"] = "0.00".into();
        assert_eq!(credit_of(&history), Ok(Credit::Unused), "{named:?}");
    }
    let mut odd = recorded("saved");
    odd.payload["balanceCreditAmount"] = "five".into();
    assert_eq!(read([odd]).credit(), Err(UNREADABLE));
}

#[test]
fn a_request_may_be_repeated_for_a_quarter_of_an_hour_and_only_as_it_was() {
    let asked = ms(ASKED).unwrap();
    let until = |branch, more: Value, digest| {
        let mut recorded = recorded(branch);
        recorded.payload = with(recorded.payload, more);
        read([recorded]).repeatable_until(digest)
    };
    let full = Some(asked + 15 * MINUTE);
    for (branch, may) in [
        ("checkout-session", full),
        ("saved", full),
        ("agentic", None),
        ("buyer-inline", None),
        ("balance", None),
    ] {
        assert_eq!(until(branch, json!({}), "digest"), may, "{branch}");
    }
    let (sooner, later) = ("2026-12-24T12:10:00.000Z", "2026-12-24T12:16:00.000Z");
    let window = json!({ "windowId": "win_1", "expiresAt": later });
    for (more, digest, may) in [
        (json!({}), "another", None),
        (json!({ "providerRequestDigest": null }), "", None),
        (json!({ "window": window }), "digest", None),
        (json!({ "wireKey": "win_1:key" }), "digest", None),
        (
            json!({ "journalDeadline": sooner }),
            "digest",
            Some(asked + 10 * MINUTE),
        ),
        (json!({ "journalDeadline": later }), "digest", full),
        (json!({ "journalDeadline": "soon" }), "digest", None),
        (json!({ "providerRequestedAt": "then" }), "digest", None),
    ] {
        assert_eq!(until("saved", more.clone(), digest), may, "{more}");
    }
    let mut over = read([recorded("saved")]);
    over.reject(Some("pi_1"), AT).unwrap();
    assert_eq!(over.repeatable_until("digest"), None);
    assert_eq!(over.asked_ms(), Some(asked));
}

#[test]
fn only_what_is_the_creation_s_own_answers_it() {
    let session = read([recorded("checkout-session")]);
    let saved = read([recorded("saved")]);
    let intent = |outcome| payments::Payment {
        kind: Kind::Intent,
        reference: "pi_1".into(),
        ..seen(outcome)
    };
    for outcome in [Outcome::Pending, Outcome::Authorized, Outcome::Captured] {
        assert!(session.made(&seen(outcome)) && saved.made(&intent(outcome)));
        assert!(!session.made(&intent(outcome)) && !saved.made(&seen(outcome)));
    }
    // Its buyer can still pay a session after a card was declined for it.
    for outcome in [Outcome::Failed, Outcome::Cancelled] {
        assert!(!session.made(&seen(outcome)) && saved.made(&intent(outcome)));
    }
    let unknown = Outcome::Unknown;
    assert!(!session.made(&seen(unknown)) && !saved.made(&intent(unknown)));
    let own = || seen(Outcome::Captured);
    for other in [
        payments::Payment {
            payment_id: None,
            ..own()
        },
        payments::Payment {
            payment_id: Some("pay_2".into()),
            ..own()
        },
    ] {
        assert!(!session.made(&other));
    }
    assert!(!read([created()]).made(&own()));

    let key = "payments:payment:pay_1:create";
    let of = |key, provider, kind, wire| saved.created_by(key, provider, kind, wire);
    let kind = "payment-session-create";
    assert!(of(key, "stripe", kind, key));
    assert!(!of("payments:payment:pay_2:create", "stripe", kind, key));
    assert!(!of(key, "adyen", kind, key));
    assert!(!of(key, "stripe", "balance-credit-capture", key));
    assert!(!of(key, "stripe", kind, "win_1:key"));
    let credit = read([recorded("balance")]);
    assert!(credit.created_by(key, "stripe", "balance-credit-capture", key));
    assert!(!read([created()]).created_by(key, "stripe", kind, key));
}

/// The digests are `providerWriteDigest`'s of the same requests.
#[test]
fn a_request_is_written_again_as_it_was_sent() {
    let request = replay::request(&read([recorded("checkout-session")])).unwrap();
    assert_eq!(request.endpoint, "/v1/checkout/sessions");
    for field in [
        "&return_url=https%3A%2F%2Fshop.example.test%2Fcheckout%2Fpayments%2Fpay_1&",
        "&line_items%5B0%5D%5Bprice_data%5D%5Bunit_amount%5D=2103&",
        "=Chase+Sets+checkout+for+2+orders&",
        "&customer=cus_1&",
        "&metadata%5Bsaved_payment_consent_id%5D=spc_1&",
        "%5Bthree_d_secure_reason_codes%5D=high-payment-amount%2Cmanual-payout-review&",
        // In the order of their names, and without the one nobody knew.
        "&metadata%5Bfulfillment_required%5D=true&metadata%5Bhigh_dollar_order%5D=false\
         &metadata%5Bmax_seller_order_amount%5D=24.50&metadata%5Bseller_account_count%5D=2\
         &metadata%5Bseller_account_ids%5D=acc_2%2Cacc_3",
    ] {
        assert!(request.body.contains(field), "{field}\n{}", request.body);
    }
    assert!(!request.body.contains("unknown"));
    assert_eq!(
        replay::digest(&request),
        "4e3fa87e0f8e5d8d146052fb087a928b26d88f6a8c4c1a96e2818002a02547b2"
    );

    let instrument = json!({
        "instrumentId": "sci_1",
        "providerCustomerReference": "cus_9",
        "providerReference": "pm_1",
        "confirmationExperience": "off-session-token",
        "consentId": "spc_9",
        "agentGrantId": "agr_1",
    });
    let mut saved = recorded("saved");
    saved.payload["orderIds"] = json!(["ord_1"]);
    saved.payload["recipe"]["savedInstrument"] = instrument;
    saved.payload["recipe"]["returnTarget"] = "account".into();
    let payment = read([fact(RECORDED, saved.payload.clone())]);
    let request = replay::request(&payment).unwrap();
    assert_eq!(request.endpoint, "/v1/payment_intents");
    let start = "amount=2103&currency=usd&customer=cus_9&payment_method=pm_1&confirm=true\
                 &off_session=true&description=Chase+Sets+order+ord_1&";
    assert!(request.body.starts_with(start), "{}", request.body);
    assert_eq!(
        replay::digest(&request),
        "18b0741acd9ccbe393ae488d991cbd9d5c8600d656718cee117e18517c2c65b7"
    );
    // With the category recorded, the request names what may pay.
    let mut named = saved.clone();
    named.payload["recipe"]["savedInstrument"]["paymentMethodCategory"] = "bank-account".into();
    let named = replay::request(&read([named])).unwrap();
    let types = "&payment_method=pm_1&allowed_payment_method_types%5B0%5D=us_bank_account&confirm=";
    let without = named.body.replace(types, "&payment_method=pm_1&confirm=");
    assert!(named.body != without && without == request.body);
    let instrument = Instrument {
        id: "sci_1",
        consent: Some("spc_9"),
        grant: Some("agr_1"),
    };
    assert_eq!(payment.instrument(), Some(instrument));

    // What is not known in full is not written.
    let unwritten = |fact: Fact| replay::request(&read([fact])).is_none();
    for branch in ["balance", "agentic", "buyer-inline", "saved"] {
        assert!(unwritten(recorded(branch)), "{branch}");
    }
    for (branch, field) in [
        ("checkout-session", "ipCollected"),
        ("checkout-session", "marketplaceRiskMetadata"),
    ] {
        let mut partial = recorded(branch);
        partial.payload["recipe"][field] = Value::Null;
        assert!(unwritten(partial), "{field}");
    }
    let mut none = recorded("checkout-session");
    none.payload["recipe"] = Value::Null;
    assert!(unwritten(none));
    saved.payload["branch"] = "checkout-session".into();
    assert!(unwritten(saved));
}

#[test]
fn a_refund_is_asked_for_only_as_it_was_requested() {
    let request = || {
        json!({
            "refundId": "rfd_1", "paymentId": "pay_1", "orderIds": ["ord_1", "ord_2"],
            "amount": "12.50", "currencyCode": "usd", "reason": "Early fraud warning",
            "processorName": "stripe", "requestedAt": ASKED,
        })
    };
    let asked = |more| fact(refund::REQUESTED, with(request(), more));
    let issued = |reference: Value| {
        fact(
            refund::ISSUED,
            json!({ "processorRefundReference": reference }),
        )
    };
    let failed = || {
        fact(
            refund::FAILED,
            json!({ "failureMessage": "It was not made." }),
        )
    };
    let read = |history: &[Fact]| refund::read(history, "rfd_1", "pay_1");
    let requested = read(&[asked(json!({}))]).unwrap();
    assert_eq!(requested.standing, Standing::Requested);
    let wanted = Wanted {
        orders: vec!["ord_1", "ord_2"],
        amount: "12.50",
        cents: 1250,
        reason: "Early fraud warning",
    };
    assert_eq!(requested.wanted(), Ok(wanted));
    let made = read(&[asked(json!({})), issued(json!("re_1"))]).unwrap();
    assert_eq!(
        (made.standing, made.reference()),
        (Standing::Issued, Some("re_1"))
    );
    let nameless = read(&[asked(json!({})), issued(Value::Null)]).unwrap();
    assert_eq!(
        (nameless.standing, nameless.reference()),
        (Standing::Issued, None)
    );
    let refused = read(&[asked(json!({})), failed()]).unwrap();
    assert_eq!(
        (refused.standing, refused.failure()),
        (Standing::Failed, Some("It was not made."))
    );
    for more in [
        json!({ "amount": "0.00" }),
        json!({ "amount": "-1.00" }),
        json!({ "currencyCode": "eur" }),
        json!({ "orderIds": ["ord_1", 2] }),
        json!({ "orderIds": [] }),
        json!({ "reason": "" }),
    ] {
        let refund = read(&[asked(more)]).unwrap();
        assert_eq!(refund.wanted(), Err(NO_REFUND));
    }
    for history in [
        vec![],
        vec![failed()],
        vec![asked(json!({})), asked(json!({}))],
        vec![asked(json!({ "refundId": "rfd_2" }))],
        vec![asked(json!({ "paymentId": "pay_2" }))],
    ] {
        assert_eq!(read(&history), Err(OTHER_REFUND));
    }
    assert_eq!(refund::stream("rfd_1"), "payments.refund-rfd_1");

    // One that failed repeats what was asked for, and fails once.
    let fail = |refund: &Refund| refund.fail("failed", Some("charge_disputed"), "Not made.", AT);
    let caused = json!({ "causation": { "kind": "support" } });
    let (kind, fact) = fail(&read(&[asked(caused.clone())]).unwrap())
        .unwrap()
        .unwrap();
    let expected = with(
        without(with(request(), caused), &["requestedAt"]),
        json!({
            "processorStatus": "failed", "failureCode": "charge_disputed",
            "failureMessage": "Not made.", "failedAt": AT,
        }),
    );
    assert_eq!((kind, fact), (refund::FAILED, expected));
    assert_eq!(fail(&refused), Ok(None));
    assert_eq!(fail(&made), Err(REFUND_ISSUED));
}

#[test]
fn a_payment_knows_what_stripe_is_to_give_back_of_a_refund() {
    let of = |refund: &str, amount: &str, credit: Option<&str>| json!({ "paymentId": "pay_1", "refundId": refund, "amount": amount, "balanceCreditRefundAmount": credit });
    let asked = || fact(REFUND_REQUESTED, of("rfd_1", "10.00", Some("2.50")));
    let before = read([created(), then(CAPTURED), asked()]);
    assert_eq!(before.refund_part("rfd_1"), Some(750));
    assert_eq!(before.refund_part("rfd_2"), None);
    assert_eq!(before.status, Status::Captured);
    // The same request says it once, and what is issued is what counts.
    let issued = fact(REFUNDED, of("rfd_1", "10.00", None));
    let after = read([created(), then(CAPTURED), asked(), asked(), issued]);
    assert_eq!(after.refund_part("rfd_1"), Some(1000));
    assert!(after.requested.is_empty());
    // One of these was once recorded without the refund it was of.
    let old = read([created(), then(CAPTURED), then(REFUNDED)]);
    assert_eq!(old.refund_part("rfd_1"), None);
}

#[test]
fn a_key_is_as_old_as_the_time_an_operator_resumed_it_at() {
    let key = "payments:refund:rfd_1";
    for (sent, ms) in [
        (key, 5),
        (
            "payments:refund:rfd_1:resumed:1700000000000",
            1_700_000_000_000,
        ),
        ("payments:refund:rfd_1:resumed:soon", 5),
        ("payments:refund:rfd_1:resumed:1:resumed:2", 5),
        ("payments:refund:rfd_10:resumed:7", 5),
        ("payments:refund:rfd_2:resumed:7", 5),
    ] {
        assert_eq!(refund::keyed_ms(key, sent, 5), ms, "{sent}");
    }
}

#[test]
fn nothing_a_person_wrote_goes_to_stripe_with_a_refund() {
    let order = format!(
        "Self-service purchase cancellation for order {}.",
        "o".repeat(80)
    );
    for (reason, told) in [
        (
            "Support spr_1: platform-coverage remedy refund released.",
            "Support spr_1: platform-coverage remedy refund released.",
        ),
        (
            "Support spr-1: return refund released after inspection window.",
            "Support spr-1: return refund released after inspection window.",
        ),
        ("Support spr_1: The card\nwas bent: a lot.", "Support spr_1"),
        ("Support spr_1: ", "Support spr_1"),
        ("Support spr 1: bent", "Refund"),
        ("Support : bent", "Refund"),
        ("support spr_1: bent", "Refund"),
        (&order, &order),
        (
            "Self-service purchase cancellation for order ord_1",
            "Refund",
        ),
        ("Self-service purchase cancellation for order .", "Refund"),
        ("The buyer changed their mind.", "Refund"),
    ] {
        assert_eq!(refund::told_reason(reason), told);
    }
    let long = format!(
        "Self-service purchase cancellation for order {}.",
        "o".repeat(81)
    );
    assert_eq!(refund::told_reason(&long), "Refund");
}

#[test]
fn why_a_refund_was_not_made_is_said_in_the_incumbent_s_words() {
    let rejected = |refusal, code: Option<&str>| {
        Unmade::from(NotMade::Rejected(Box::new(Rejection {
            status: 400,
            request_id: None,
            kind: None,
            code: code.map(str::to_owned),
            message_code: None,
            decline_code: None,
            param: None,
            refusal,
        })))
    };
    let unsure = |error| Unmade::from(NotMade::Unsure(error));
    use chase_sets_stripe::Error;
    let source = include_str!("../../../../refunds/integrations/refund-effect-retry.ts");
    for (unmade, code) in [
        (Unmade::default(), "request-failed"),
        (unsure(Error::Unreachable), "request-failed"),
        (Error::Unreadable.into(), "request-failed"),
        (Error::Refused(403).into(), "processor-access"),
        (Error::Refused(429).into(), "processor-unavailable"),
        (Error::Refused(503).into(), "processor-unavailable"),
        (Error::Refused(404).into(), "processor-rejected"),
        (
            rejected(Refusal::KeyConflict, Some("x")),
            "processor-key-conflict",
        ),
        (rejected(Refusal::Final, None), "processor-refused"),
        (rejected(Refusal::Access, None), "processor-access"),
        (rejected(Refusal::Balance, None), "processor-balance"),
        (
            rejected(Refusal::Unavailable, None),
            "processor-unavailable",
        ),
        (rejected(Refusal::Other, None), "processor-rejected"),
    ] {
        assert_eq!(unmade.code(), code);
        let message = unmade.message();
        let words = message.strip_suffix(&format!(" ({code}).")).unwrap();
        let recorded = [format!("\"{code}\": \"{words}\"")];
        assert!(source.contains(&recorded[0]), "{message}");
    }
    let refused = rejected(Refusal::Final, Some("charge_disputed")).message();
    assert_eq!(
        refused,
        "The payment processor refused this refund (processor-refused, processor code charge_disputed)."
    );
    for (code, kept) in [
        ("a", true),
        ("a_1", true),
        ("", false),
        ("_a", false),
        ("1a", false),
        ("Card declined", false),
    ] {
        let own = refund::machine_code(Some(code));
        assert_eq!(own, kept.then_some(code));
    }
    assert_eq!(
        refund::machine_code(Some(&"a".repeat(64))).map(str::len),
        Some(64)
    );
    assert_eq!(refund::machine_code(Some(&"a".repeat(65))), None);
    assert_eq!(
        refund::refused("rfd_1", None),
        "Refund rfd_1 was refused by the payment processor and needs manual review: no reason was recorded."
    );
    assert_eq!(
        refund::undone("rfd_1", "failed", Some("lost_or_stolen_card"), false),
        "Refund rfd_1 was accepted by the payment processor, which then failed it (lost_or_stolen_card). It did not reach the buyer and needs manual review."
    );
    assert_eq!(
        refund::undone("rfd_1", "cancelled", None, true),
        "Refund rfd_1 was recorded as issued and the payment processor then cancelled it. It did not reach the buyer and needs manual review."
    );
    let runtime = include_str!("../../../../refunds/api/runtime.ts");
    for words in [
        refund::unresolved("${refundId}"),
        refund::conflicting("${refundId}"),
    ] {
        assert!(runtime.contains(&format!("`{words}`")), "{words}");
    }
}

/// The incumbent's, whose line ends depend on the checkout.
fn plain(source: &str) -> String {
    source.replace("\r\n", "\n")
}

/// FNV-1a, to notice when a text this was written from changes.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// This job must follow a change of any of these.
#[test]
fn what_this_was_written_from_has_not_changed() {
    let (from_start, to_end) = ("", "");
    let queries: &[(&str, &str, u64)] = &[
        (
            "export async function listPaymentIdsForOrderDeadline(",
            "export async function getCapturedPaymentByOrderId(",
            0x782f_728c_10aa_dc8d,
        ),
        (
            "export async function markPaymentCreationReservationInactive(",
            "export async function recordReservationHoldIntent(",
            0x343d_daae_518e_3b68,
        ),
        (
            "export async function failMarkedPaymentCreationReservation(",
            "export async function listSavedCheckoutInstruments(",
            0x0658_4c82_94cd_d8fd,
        ),
        (
            "export async function recordPaymentProviderIdempotencyKey(",
            "export async function recordPaymentProviderOperationPending(",
            0x5ce6_af27_36f1_a6e1,
        ),
        (
            "export async function claimPaymentCreations(",
            "export async function markInlinePaymentDispatched(",
            0x5910_e3c7_2f37_275e,
        ),
        (
            "export async function blockPaymentCreationReplay(",
            "export async function enqueueWebhookProviderOperation(",
            0xa158_98e1_cd75_631b,
        ),
        (
            "export async function recordPaymentProviderOperationSucceeded(",
            "export async function getPaymentProviderIdempotencyKey(",
            0xb0fd_eab6_a259_bff1,
        ),
        (
            "export async function listPaymentProviderOperationsNeedingReconciliation(",
            "export async function listPaymentProviderIdempotencyKeys(",
            0x00ce_f224_b771_0f89,
        ),
        (
            "export async function listPaymentsNeedingReconciliation(",
            to_end,
            0x403e_1ee0_4a0f_c7ab,
        ),
    ];
    let domain: &[(&str, &str, u64)] = &[
        (
            "    case \"AttachPaymentProviderSession\": {",
            "    case \"RequestPaymentRefund\": {",
            0x9c65_871f_7820_e3af,
        ),
        (
            "    case \"RecordPaymentLiabilityShiftOutcome\": {",
            "export const evolvePayment",
            0xaf5e_2159_8e87_f3c8,
        ),
        ("export const evolvePayment", to_end, 0xa4e2_84f9_cbe8_8cdc),
    ];
    let runtime: &[(&str, &str, u64)] = &[
        (
            "function paymentCommandFromProviderResult(",
            "const checkoutRecoverySource",
            0x870c_c974_42a7_f7f6,
        ),
        (
            "function buildMarketplaceRiskMetadata(",
            "type CardAuthenticationAssessment",
            0x450f_4de6_a24e_b6a2,
        ),
        (
            "  async function applyProviderPaymentResult(",
            "  return {\n    commandHandler,",
            0xd523_e6c4_fda9_d21e,
        ),
        (
            "    async scanPaymentsNeedingReconciliation(",
            "    async processWebhook(",
            0x046f_6bae_48ab_b07e,
        ),
        (
            "    async reconcileOrderPaymentBeforeDeadline(",
            "    submitDisputeEvidence:",
            0xb690_5944_b682_36d1,
        ),
        (
            "type ReconcileOrderPaymentBeforeDeadline",
            "/** The orders of a payment about to start.",
            0xd8bc_e4df_3052_f0ec,
        ),
        (
            "async function holdOrdersAgain(",
            "/** Asks for all of an account's saved methods at once",
            0xc823_52d6_0e44_a095,
        ),
        (
            "function isSameLiabilityShift(",
            "function fraudRefundId(",
            0x858e_7861_f39f_42d9,
        ),
    ];
    let refunds: &[(&str, &str, u64)] = &[
        (
            "const processorRefundPart =",
            "/**\n * Whether every refund the processor holds",
            0x9576_4d05_9d1a_8c76,
        ),
        (
            "export async function submitRefundEffectOperation(",
            "const resumeRefusals",
            0x46a6_3b3a_e77e_93b7,
        ),
    ];
    let refund_domain: &[(&str, &str, u64)] = &[
        (
            "    case \"RecordRefundFailure\":",
            "    default:",
            0x2c60_80a3_afe4_6294,
        ),
        ("export const evolveRefund", to_end, 0xcea9_ab9d_8ed1_365b),
    ];
    let effects: &[(&str, &str, u64)] = &[
        (
            "const refundOperationKeyPrefix",
            "/**\n * Marks the effect waiting on this refund as handed to the payment processor once",
            0x27d1_047f_2fef_3ac1,
        ),
        (
            "export async function recordRefundEffectAttemptFailed(",
            "/**\n * Parks the effect of a refund the processor accepted",
            0x522b_9aa3_4f41_1d78,
        ),
        (
            "export const refundDidNotReachBuyer",
            "type RefundStream",
            0x02c3_1380_5b53_e9cf,
        ),
    ];
    let waits = (
        "export async function listOverdueWaitingRefundEffects(",
        to_end,
        0x78ab_2d63_a669_3972,
    );
    let effect = (
        "export async function submitWebhookProviderOperation(",
        "export async function tryWebhookProviderOperation(",
        0x6302_8353_5e8f_d5ff,
    );
    for (source, parts) in [
        (include_str!("../../../read-model/queries.ts"), queries),
        (include_str!("../../../domain/domain.ts"), domain),
        (include_str!("../../runtime.ts"), runtime),
        (
            include_str!("../../creation-recovery.ts"),
            &[(from_start, to_end, 0x6b9b_8119_8191_e6d2)],
        ),
        (
            include_str!("../../reservation-sweep.ts"),
            &[(from_start, to_end, 0x82b9_3ccb_b374_c2e5)],
        ),
        (include_str!("../../webhook-effects.ts"), &[effect]),
        (include_str!("../../../../refunds/api/runtime.ts"), refunds),
        (
            include_str!("../../../../refunds/domain/domain.ts"),
            refund_domain,
        ),
        (
            include_str!("../../../../refunds/domain/processor-reason.ts"),
            &[(from_start, to_end, 0x0726_5d69_857d_b69a)],
        ),
        (
            include_str!("../../../../refunds/integrations/refund-effect-retry.ts"),
            effects,
        ),
        (
            include_str!("../../../../refunds/integrations/refund-effect-waits.ts"),
            &[waits],
        ),
    ] {
        let source = plain(source);
        for (from, until, hash) in parts {
            let start = source.find(from).expect(from);
            let part = &source[start..];
            let end = match *until {
                "" => part.len(),
                until => part.find(until).expect(until),
            };
            assert_eq!(fnv(&part[..end]), *hash, "{from}");
        }
    }
}

#[test]
fn the_reasons_are_in_the_incumbent_s_words() {
    let domain = include_str!("../../../domain/domain.ts");
    let runtime = include_str!("../../runtime.ts");
    for reason in [
        NOT_CREATED,
        SECOND_ROOT,
        ODD_ATTACHMENT,
        ODD_REJECTION,
        NOT_PENDING,
        NOT_ATTACHED,
        CAPTURED_WHEN_CANCELLED,
        ALREADY_CAPTURED,
        NEVER_ACCEPTED,
        CREDIT_RETURNED,
        CAPTURED_WHEN_REFUNDED,
        CAPTURED_WHEN_DISPUTED,
        FAILED_WHEN_CAPTURED,
        FAILED_WHEN_CANCELLED,
        CANCELLED_WHEN_CAPTURED,
    ] {
        let words = format!("\"{}\"", reason.words);
        assert!(domain.contains(&words), "{words}");
    }
    for reason in [
        UNREADABLE,
        OTHER_PROCESSOR,
        OTHER_REFERENCE,
        OTHER_PAYMENT,
        CAPTURE_RETURNED,
        OTHER_CAPTURE,
        OTHER_CANCELLATION,
        PAID_OTHERWISE,
        STILL_PENDING,
        OTHER_REFUND,
        NO_REFUND,
    ] {
        let words = format!("\"{}\"", reason.words);
        assert!(runtime.contains(&words), "{words}");
    }
    let refund = include_str!("../../../../refunds/domain/domain.ts");
    for kind in [refund::REQUESTED, refund::ISSUED, refund::FAILED] {
        assert!(refund.contains(&format!("\"{kind}\"")), "{kind}");
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use super::{UNREADABLE, created, plain, read, seen};
    use crate::postgres::{
        deadline::{Doubt, NO_RESULT, OTHER_KIND, verified},
        *,
    };
    use chase_sets_stripe::{
        LIMIT,
        payments::{Kind, Outcome, Payment},
    };

    /// A statement without its spaces and without the types it names for its parameters,
    /// which the incumbent leaves to its driver.
    fn bare(statement: &str) -> String {
        let types = [
            "::text::timestamptz",
            "::text::jsonb",
            "::text::numeric",
            "::text",
            "::int",
        ];
        let bare = statement.split_whitespace().collect::<String>();
        types
            .iter()
            .fold(bare, |bare, named| bare.replace(named, ""))
    }

    #[test]
    fn what_changes_a_row_is_the_incumbent_s() {
        let queries = plain(include_str!("../../../read-model/queries.ts"));
        for statement in [
            creations::BLOCK,
            creations::FINISH,
            creations::LET_GO,
            reservations::CLEANED,
            reservations::FAIL.strip_suffix(" IS TRUE").unwrap(),
            refunds::DEFER,
            refunds::PUT_BACK,
            refunds::CHECKED,
        ] {
            assert!(queries.contains(&format!("`{statement}`")), "{statement}");
        }
        let queries = bare(&queries);
        let (succeed, _) = operations::SUCCEED.split_once("AND (status").unwrap();
        let succeed = format!("`{}", bare(succeed));
        assert!(queries.contains(&succeed), "{succeed}");
        let parked = refunds::LIST_PARKED.replace("100", "$1");
        for statement in [
            RESERVATION_OVER,
            HELD_BY_ANOTHER,
            HOLD_AGAIN,
            RECORD_KEY,
            operations::FAIL,
            &parked,
        ] {
            let bare = format!("`{}`", bare(statement));
            assert!(queries.contains(&bare), "{statement}");
        }
        let effects = bare(include_str!(
            "../../../../refunds/integrations/refund-effect-retry.ts"
        ));
        for [cancelled, support] in [refunds::SUBMITTED, refunds::ATTEMPTED, refunds::PARKED] {
            let of = |statement: &str, table| bare(statement).replace(table, "${table}");
            let statement = of(cancelled, "payments_order_cancellation_refund_effects");
            assert_eq!(statement, of(support, "payments_support_refund_effects"));
            assert!(effects.contains(&format!("`{statement}")), "{statement}");
        }
        let wallet = include_str!("../../balance-credit-resolver.ts");
        assert!(wallet.contains("hasReleasedSpendHold"));
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_what_stripe_did_is_recorded() {
        let schedule = PaymentReconciliation::SCHEDULE;
        assert!(schedule.valid() && !FURTHER.contains(&schedule.target));
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("\"{}\"", schedule.name)));
        assert!(RESERVING < CREATING && CREATING < PAYING && PAYING < ASKING);
        assert!(ASKING + LIMIT <= ANSWERED && ANSWERED < schedule.pass_timeout);
    }

    /// Whether it is for the right amount is asked only of a capture, when it is recorded.
    #[test]
    fn what_stripe_says_settles_a_payment_only_when_it_is_of_that_one() {
        let payment = read([created()]);
        let says = |seen: Payment| {
            let seen = verified(&payment, Some(seen));
            seen.map(|seen| seen.outcome).map_err(|why| why.code)
        };
        for outcome in [
            Outcome::Authorized,
            Outcome::Captured,
            Outcome::Failed,
            Outcome::Cancelled,
            Outcome::Pending,
        ] {
            let amount = Some(2102);
            assert_eq!(says(seen(outcome)), Ok(outcome));
            let other = Payment {
                amount,
                ..seen(outcome)
            };
            assert_eq!(says(other), Ok(outcome));
        }
        assert_eq!(verified(&payment, None), Err(NO_RESULT));
        assert_eq!(says(seen(Outcome::Unknown)), Err(NO_RESULT.code));
        let kind = Kind::Intent;
        let own = || seen(Outcome::Captured);
        assert_eq!(says(Payment { kind, ..own() }), Err(OTHER_KIND.code));
        let payment_id = Some("pay_2".into());
        let theirs = Payment {
            payment_id,
            ..own()
        };
        assert_eq!(says(theirs), Err("payment-mismatch"));
    }

    /// Ordering cancels an order only when nothing keeps its payments from being over.
    #[test]
    fn an_order_s_payments_are_over_only_when_nothing_is_left_to_doubt() {
        use BeforeDeadline::{NotCaptured, StillOpen};
        use chase_sets_stripe::Error::{self, *};
        let after = |reasons: &[Error], open| {
            let mut doubt = Doubt {
                open,
                ..Doubt::default()
            };
            for error in reasons {
                let Fault::Left(reason) = (*error).into() else {
                    panic!("the pass goes on");
                };
                doubt.leave(reason);
            }
            doubt
        };
        assert_eq!(after(&[], false).end(), Ok(NotCaptured));
        assert_eq!(after(&[], true).end(), Ok(StillOpen));
        let missing = Err(Unverified::Unclear("missing-at-stripe"));
        assert_eq!(after(&[Refused(404), Refused(401)], true).end(), missing);
        for error in [
            Error::Unreachable,
            Unreadable,
            Refused(429),
            Refused(500),
            Refused(503),
        ] {
            let unreachable = Ok(BeforeDeadline::Unreachable);
            assert_eq!(after(&[Refused(404), error], true).end(), unreachable);
        }
        // A payment whose facts cannot be read can have been captured.
        let mut doubt = Doubt::default();
        doubt.leave(UNREADABLE);
        assert_eq!(doubt.end(), Err(Unverified::Unclear("record-refused")));
        doubt.leave(TIME_SPENT);
        assert_eq!(doubt.end(), Err(Unverified::Unasked));
        let runtime = plain(include_str!("../../runtime.ts"));
        assert!(runtime.contains("PAYMENT_UNSEEN_BY_ORDERING_MS = 15 * 60 * 1000;"));
        assert_eq!(deadline::UNSEEN_MS, 15 * 60 * 1000);
        assert!(runtime.contains("status === 429 || status >= 500"));
    }

    /// `JOB_FAILURE`, without which the worker takes a whole pass for one that failed.
    fn legible(code: &str) -> bool {
        let words: Vec<_> = code.split('-').collect();
        let word = |word: &&str| {
            (2..=20).contains(&word.len()) && word.bytes().all(|of| of.is_ascii_lowercase())
        };
        (2..=4).contains(&words.len()) && words.iter().all(word)
    }

    #[test]
    fn the_worker_can_read_what_a_pass_left() {
        let mut codes = 0;
        for source in [
            include_str!("reason.rs"),
            include_str!("postgres.rs"),
            include_str!("postgres/creations.rs"),
            include_str!("postgres/deadline.rs"),
            include_str!("postgres/operations.rs"),
            include_str!("postgres/payments.rs"),
            include_str!("postgres/refunds.rs"),
            include_str!("postgres/reservations.rs"),
            include_str!("postgres/wallet.rs"),
        ] {
            for said in source.split("reason(").skip(1) {
                let Some(said) = said.trim_start().strip_prefix('"') else {
                    continue;
                };
                let code = said.split('"').next().unwrap();
                assert!(legible(code), "{code}");
                codes += 1;
            }
        }
        assert!(codes > 45, "{codes}");
        for error in [
            chase_sets_stripe::Error::Unreachable,
            chase_sets_stripe::Error::Unreadable,
            chase_sets_stripe::Error::Refused(400),
            chase_sets_stripe::Error::Refused(401),
            chase_sets_stripe::Error::Refused(404),
            chase_sets_stripe::Error::Refused(429),
            chase_sets_stripe::Error::Refused(500),
        ] {
            let Fault::Left(reason) = error.into() else {
                panic!("the pass goes on");
            };
            assert!(legible(reason.code), "{}", reason.code);
        }
        assert_eq!(
            named("payments:refund:rfd_1-a.b c"),
            "payments.refund.rfd_1-a.b.c"
        );
        assert_eq!(named(&"\u{e9}".repeat(200)), ".".repeat(96));
        let worker = include_str!(
            "../../../../../../../infrastructure/platform-runtime/projection-socket.ts"
        );
        assert!(worker.contains("[0-9A-Za-z._-]{1,96}="));
        assert!(worker.contains("|[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:"));
    }
}
