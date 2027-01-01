use super::{refund::*, *};
use chase_sets_payments_wallet_funding_runner::{
    BANK_FAILURES, QUOTED, REFUND_ATTENTION_RECORDED, REFUND_FAILED, REFUNDED,
};
use chase_sets_stripe::{
    payments::Kind,
    refunds::{Listed, Refund, Refusal, Rejection, Status},
};

const QUOTED_AT: &str = "2026-12-23T12:00:00.000Z";
/// A day after it was quoted, to the millisecond.
pub(crate) const AT: &str = "2026-12-24T12:00:00.000Z";
pub(crate) const LATE: &str = "2026-12-24T12:00:00.001Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.wallet-funding-wfp_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn quoted() -> Fact {
    let quote = json!({
        "fundingId": "wfp_1",
        "accountId": "acc_1",
        "requestedAmount": "25.00",
        "feeAmount": "1.03",
        "grossAmount": "26.03",
        "currencyCode": "usd",
        "quoteFingerprint": "fp_1",
        "quotedAt": QUOTED_AT,
        "savedInstrumentId": null,
    });
    fact(QUOTED, quote)
}

fn claimed() -> Fact {
    fact(SUBMISSION_CLAIMED, json!({ "at": QUOTED_AT }))
}

fn created() -> Fact {
    let created = json!({ "processorPaymentReference": "pi_1", "processorRedirectUrl": null });
    fact(CREATED, created)
}

fn told(kind: &str) -> Fact {
    fact(kind, about("pi_1", QUOTED_AT, json!({})))
}

/// The payload of a fact about the funding, with more of its own.
pub(crate) fn about(reference: &str, at: &str, more: Value) -> Value {
    let mut about = json!({
        "fundingId": "wfp_1",
        "accountId": "acc_1",
        "requestedAmount": "25.00",
        "feeAmount": "1.03",
        "grossAmount": "26.03",
        "currencyCode": "usd",
        "processorPaymentReference": reference,
        "occurredAt": at,
    });
    about.as_object_mut().unwrap().extend(object(more));
    about
}

/// A refund as it was recorded, with more of its own.
pub(crate) fn refund(id: &str, status: &str, more: Value) -> Value {
    let mut refund = json!({
        "accountId": "acc_1",
        "fundingId": "wfp_1",
        "refundId": id,
        "currencyCode": "usd",
        "amount": "5.00",
        "status": status,
        "reservationId": "rsv_1",
        "processorRefundReference": null,
        "providerIdempotencyKey": format!("payments:wallet-funding:wfp_1:refund:{id}"),
        "processorStatus": "unknown",
        "outcomeEvidenceId": null,
        "updatedAt": QUOTED_AT,
        "exception": null,
    });
    refund.as_object_mut().unwrap().extend(object(more));
    refund
}

fn read(history: impl IntoIterator<Item = Fact>) -> Funding {
    let history: Vec<_> = [quoted()].into_iter().chain(history).collect();
    Funding::read(&history).unwrap()
}

/// A captured funding with one refund, `wfr_1`.
pub(crate) fn refunding(status: &str, more: Value) -> Funding {
    let recorded = fact(REFUND_OPERATION_RECORDED, refund("wfr_1", status, more));
    read([claimed(), created(), told(CAPTURED), recorded])
}

pub(crate) fn decided(funding: &mut Funding) -> Vec<Event> {
    std::mem::take(&mut funding.decided)
}

/// The refund `wfr_1` as it was recorded, with more of its own.
pub(crate) fn recorded(status: &str, more: Value) -> Event {
    (REFUND_OPERATION_RECORDED, refund("wfr_1", status, more))
}

/// `more` with what `then` changes.
pub(crate) fn with(more: &Value, then: Value) -> Value {
    let mut both = more.clone();
    both.as_object_mut().unwrap().extend(object(then));
    both
}

/// What Stripe says of `re_1` when it is asked.
fn found(cents: i64, status: Status) -> Refund {
    Refund {
        reference: "re_1".into(),
        amount: cents,
        currency: Some("usd".into()),
        status,
        failure_reason: None,
        failure_transaction: None,
    }
}

fn rejection() -> Rejection {
    Rejection {
        status: 400,
        request_id: Some("req_1".into()),
        kind: Some("invalid_request_error".into()),
        code: Some("charge_already_refunded".into()),
        message_code: None,
        decline_code: None,
        param: None,
        refusal: Refusal::Final,
    }
}

/// What is on record of a refund that Stripe refused to make.
pub(crate) fn turned_down() -> Value {
    json!({
        "exception": "create-rejected-proof-pending",
        "rejectedAt": QUOTED_AT,
        "rejection": {
            "httpStatus": 400, "providerRequestId": "req_1", "type": "invalid_request_error",
            "code": "charge_already_refunded", "messageCode": null, "declineCode": null,
            "param": null,
        },
    })
}

/// A paid refund on Stripe's list: this funding's `own`, or somebody else's.
pub(crate) fn listed(reference: &str, own: Option<&str>, cents: i64) -> Listed {
    Listed {
        reference: reference.into(),
        status: "succeeded".into(),
        refund_id: own.map(str::to_owned),
        payment_id: own.map(|_| "wfp_1".into()),
        purpose: own.map(|_| "wallet-funding".into()),
        amount: Some(cents),
        currency: Some("usd".into()),
    }
}

#[test]
fn a_funding_nobody_submitted_ends_once_it_is_over_a_day_old() {
    let mut never_sent = about("", LATE, json!({ "reason": "stale_pending" }));
    never_sent["processorPaymentReference"] = Value::Null;
    for (history, at, prepaid, stale, ends) in [
        (vec![], LATE, true, true, true),
        (vec![], AT, true, false, false),
        // Nobody may pay what Settlement would not hold.
        (vec![], AT, false, true, true),
        (vec![claimed()], LATE, true, true, false),
        (vec![claimed(), created()], AT, false, true, false),
        (vec![claimed(), created()], AT, true, false, false),
    ] {
        let mut funding = read(history);
        assert_eq!(funding.begin(at, prepaid), Ok(Some(stale)));
        assert_eq!(funding.freed, ends);
        let mut failed = never_sent.clone();
        failed["occurredAt"] = at.into();
        let events = if ends { vec![(FAILED, failed)] } else { vec![] };
        assert_eq!(decided(&mut funding), events);
    }
    // The amount of one that was over before is freed again.
    let mut over = read([told(FAILED)]);
    assert_eq!(over.begin(AT, true), Ok(Some(false)));
    assert!(over.freed && over.decided.is_empty());

    for quoted_at in [Value::Null, json!("soon")] {
        let mut quote = quoted();
        quote.payload["quotedAt"] = quoted_at;
        let mut undated = Funding::read(&[quote]).unwrap();
        assert_eq!(undated.begin(LATE, true), Ok(Some(false)));
    }
    let mut nothing = Funding::read(&[]).unwrap();
    assert_eq!(nothing.begin(LATE, true), Ok(None));
}

#[test]
fn stripe_is_asked_until_a_funding_is_captured_or_over() {
    for (history, open, closed) in [
        (vec![], false, false),
        (vec![claimed()], true, false),
        (vec![claimed(), created()], true, false),
        (vec![created()], true, false),
        (vec![claimed(), created(), told(AUTHORIZED)], true, false),
        // One that failed on a payment can still be paid on it.
        (vec![claimed(), created(), told(FAILED)], true, false),
        (vec![claimed(), told(FAILED)], false, true),
        (vec![told(FAILED)], false, true),
        (vec![claimed(), created(), told(CANCELLED)], false, true),
        (vec![claimed(), created(), told(CAPTURED)], false, false),
        (
            vec![claimed(), created(), told(CANCELLED), told(CAPTURED)],
            false,
            false,
        ),
    ] {
        let kinds: Vec<_> = history.iter().map(|fact| fact.kind.clone()).collect();
        let funding = read(history);
        let stands = (funding.open(), funding.closed());
        assert_eq!(stands, (open, closed), "{kinds:?}");
    }
}

#[test]
fn stripe_not_having_a_payment_ends_only_one_asked_for_over_a_day_ago() {
    let mut never_made = about("", LATE, json!({ "reason": "never_created" }));
    never_made["processorPaymentReference"] = Value::Null;
    let mut funding = read([claimed()]);
    assert_eq!(funding.never_created(AT), Ok(false));
    assert_eq!(decided(&mut funding), []);
    assert_eq!(funding.never_created(LATE), Ok(true));
    assert_eq!(decided(&mut funding), [(FAILED, never_made)]);
    assert!(funding.freed);
    // Claimed again it is still counted from the first time.
    let again = fact(SUBMISSION_CLAIMED, json!({ "at": LATE }));
    assert_eq!(read([claimed(), again]).never_created(LATE), Ok(true));
    // One that Stripe named, or that nobody asked for, is not ended by it.
    assert_eq!(read([claimed(), created()]).never_created(LATE), Ok(false));
    assert_eq!(read([]).never_created(LATE), Ok(false));
}

fn answer(seen: Option<Seen>) -> Answer<'static> {
    Answer {
        reference: "pi_1",
        seen,
        amount: Some(2603),
        currency: Some("USD"),
        returned: false,
        is_processing: false,
        failure: None,
    }
}

#[test]
fn a_payment_is_kept_under_the_first_name_stripe_gave_it() {
    let mut funding = read([claimed()]);
    assert_eq!(funding.observe(&answer(None), AT), Ok(None));
    let payload = json!({ "processorPaymentReference": "pi_1", "processorRedirectUrl": null });
    assert_eq!(decided(&mut funding), [(CREATED, payload)]);
    assert_eq!(funding.reference(), Some("pi_1"));
    assert_eq!(funding.observe(&answer(None), AT), Ok(None));
    let mut other = answer(Some(Seen::Captured));
    other.reference = "pi_2";
    assert_eq!(funding.observe(&other, AT), Err(Refused));
    assert_eq!(decided(&mut funding), []);
}

#[test]
fn a_capture_counts_only_for_the_whole_amount_and_with_no_money_returned() {
    let mismatch = Some("funding-provider-amount-mismatch");
    let returned = Some("funding-provider-money-returned");
    for (amount, currency, went_back, uncounted) in [
        (Some(2603), Some("USD"), false, None),
        (Some(2602), Some("usd"), false, mismatch),
        (None, Some("usd"), false, mismatch),
        (Some(2603), Some("eur"), false, mismatch),
        (Some(2603), None, false, mismatch),
        (Some(1), Some("usd"), true, returned),
    ] {
        let mut funding = read([claimed(), created()]);
        let captured = Answer {
            amount,
            currency,
            returned: went_back,
            ..answer(Some(Seen::Captured))
        };
        assert_eq!(funding.observe(&captured, AT), Ok(uncounted));
        assert_eq!(funding.captured(), uncounted.is_none());
        assert_eq!(funding.decided.is_empty(), uncounted.is_some());
    }
    // An amount this does not read is nobody's.
    let mut quote = quoted();
    quote.payload["grossAmount"] = json!("26.030");
    let mut odd = Funding::read(&[quote, claimed(), created()]).unwrap();
    let mut unread = answer(Some(Seen::Captured));
    unread.amount = None;
    assert_eq!(odd.observe(&unread, AT), Ok(mismatch));
}

#[test]
fn a_cancellation_counts_unless_it_names_other_money() {
    for (amount, currency, counts) in [
        (Some(2603), Some("USD"), true),
        (Some(2602), Some("usd"), false),
        (Some(2603), Some("eur"), false),
        (Some(2603), None, false),
        (None, Some("eur"), true),
        (Some(0), Some("usd"), true),
    ] {
        for seen in [Seen::Cancelled, Seen::Expired] {
            let mut funding = read([claimed(), created()]);
            let ended = Answer {
                amount,
                currency,
                ..answer(Some(seen))
            };
            let uncounted = (!counts).then_some("funding-provider-amount-mismatch");
            assert_eq!(funding.observe(&ended, AT), Ok(uncounted));
            assert_eq!(funding.freed, counts, "{seen:?} {amount:?} {currency:?}");
            assert_eq!(funding.decided.is_empty(), !counts);
        }
    }
}

#[test]
fn what_became_of_a_payment_is_recorded_once_and_a_capture_whatever_came_before() {
    let fact = |more| about("pi_1", AT, more);
    let failed = |reason: &str| Some((FAILED, fact(json!({ "reason": reason }))));
    let before = || vec![claimed(), created()];
    let then = |kind| before().into_iter().chain([told(kind)]).collect::<Vec<_>>();
    let plain = |kind| Some((kind, fact(json!({}))));
    for (history, seen, event, frees) in [
        (before(), Seen::Authorized, plain(AUTHORIZED), false),
        (then(AUTHORIZED), Seen::Authorized, None, false),
        (before(), Seen::Captured, plain(CAPTURED), false),
        (before(), Seen::Failed, failed("provider_failed"), false),
        (before(), Seen::Cancelled, plain(CANCELLED), true),
        (before(), Seen::Expired, failed("stale_pending"), true),
        (then(FAILED), Seen::Captured, plain(CAPTURED), false),
        (then(CANCELLED), Seen::Captured, plain(CAPTURED), false),
        (then(FAILED), Seen::Failed, None, false),
        (then(FAILED), Seen::Authorized, None, false),
        // Its amount is freed although the failure stands.
        (then(FAILED), Seen::Cancelled, None, true),
        (then(FAILED), Seen::Expired, None, true),
        (then(CANCELLED), Seen::Expired, None, true),
        (then(CAPTURED), Seen::Captured, None, false),
        (then(CAPTURED), Seen::Cancelled, None, false),
        (then(CAPTURED), Seen::Expired, None, false),
    ] {
        let mut funding = read(history);
        assert_eq!(funding.observe(&answer(Some(seen)), AT), Ok(None));
        assert_eq!(funding.freed, frees, "{seen:?}");
        assert_eq!(
            decided(&mut funding),
            Vec::from_iter(event),
            "{seen:?} of {:?}",
            funding.status()
        );
    }
}

/// The same, paid from a bank account.
fn debited(history: impl IntoIterator<Item = Fact>) -> Funding {
    let mut quote = quoted();
    quote.payload["paymentMethodCategory"] = json!("bank-account");
    let history: Vec<_> = [quote].into_iter().chain(history).collect();
    Funding::read(&history).unwrap()
}

/// A payment as Stripe has it.
fn standing(outcome: Outcome, status: &str) -> Payment {
    Payment {
        kind: Kind::Intent,
        reference: "pi_1".into(),
        outcome,
        status: status.into(),
        payment_id: None,
        amount: Some(2603),
        currency: Some("usd".into()),
        failure_code: None,
        failure_message: None,
        redirect_url: None,
        client_secret: None,
        declined: false,
        liability: None,
        returned: None,
    }
}

#[test]
fn a_debit_that_failed_can_still_be_cancelled() {
    let fact = |more| about("pi_1", AT, more);
    let failed = |reason: &str| Some((FAILED, fact(json!({ "reason": reason }))));
    let plain = |kind| Some((kind, fact(json!({}))));
    let before = || vec![claimed(), created()];
    let then = |kind| before().into_iter().chain([told(kind)]).collect::<Vec<_>>();
    for (history, seen, event, frees) in [
        (before(), Seen::Failed, failed("debit-refused"), false),
        (
            then(AUTHORIZED),
            Seen::Failed,
            failed("debit-refused"),
            false,
        ),
        (then(FAILED), Seen::Failed, None, false),
        (then(FAILED), Seen::Authorized, None, false),
        (then(FAILED), Seen::Cancelled, plain(CANCELLED), true),
        (then(FAILED), Seen::Expired, plain(CANCELLED), true),
        (before(), Seen::Expired, plain(CANCELLED), true),
        (then(CANCELLED), Seen::Failed, None, false),
        (then(FAILED), Seen::Captured, plain(CAPTURED), false),
        (then(CAPTURED), Seen::Failed, None, false),
    ] {
        let mut funding = debited(history);
        assert_eq!(funding.observe(&answer(Some(seen)), AT), Ok(None));
        let flags = (funding.freed, funding.restored);
        assert_eq!(flags, (frees, false), "{seen:?}");
        assert_eq!(decided(&mut funding), Vec::from_iter(event), "{seen:?}");
    }
    for (code, reason) in [
        (Some("insufficient_funds"), "insufficient-funds"),
        (Some("account_closed"), "account-unavailable"),
        (Some("bank_account_unusable"), "account-unavailable"),
        (Some("no_account"), "account-unavailable"),
        (Some("something else"), "debit-refused"),
        (None, "debit-refused"),
    ] {
        let mut funding = debited(before());
        funding.saw(Seen::Failed, code, AT).unwrap();
        assert_eq!(funding.state()["bankFailure"], reason);
        assert_eq!(decided(&mut funding), Vec::from_iter(failed(reason)));
        // A card is told nothing of it.
        let mut card = read(before());
        card.saw(Seen::Failed, code, AT).unwrap();
        assert_eq!(
            decided(&mut card),
            Vec::from_iter(failed("provider_failed"))
        );
    }
}

#[test]
fn a_debit_the_bank_works_on_counts_and_is_left_alone() {
    let working = Answer {
        is_processing: true,
        ..answer(None)
    };
    let authorized = || vec![(AUTHORIZED, about("pi_1", AT, json!({})))];
    for (history, events, restored) in [
        (vec![claimed(), created()], authorized(), false),
        (vec![claimed(), created(), told(AUTHORIZED)], vec![], false),
        // It was tried again after it failed.
        (vec![claimed(), created(), told(FAILED)], authorized(), true),
        (vec![claimed(), created(), told(CANCELLED)], vec![], false),
        (vec![claimed(), created(), told(CAPTURED)], vec![], false),
    ] {
        let mut funding = debited(history);
        assert_eq!(funding.observe(&working, AT), Ok(None));
        assert_eq!((funding.freed, funding.restored), (false, restored));
        assert_eq!(decided(&mut funding), events);
    }
    let mut card = read([claimed(), created()]);
    assert_eq!(card.observe(&working, AT), Ok(None));
    assert_eq!(decided(&mut card), []);

    let (card, debit) = (read([claimed()]), debited([claimed()]));
    for (outcome, status, late, of_card, of_debit) in [
        (Outcome::Pending, "processing", true, true, false),
        (
            Outcome::Pending,
            "requires_payment_method",
            true,
            true,
            true,
        ),
        (
            Outcome::Pending,
            "requires_payment_method",
            false,
            false,
            false,
        ),
        (Outcome::Failed, "requires_payment_method", true, true, true),
        (
            Outcome::Failed,
            "requires_payment_method",
            false,
            false,
            true,
        ),
        (Outcome::Authorized, "requires_capture", true, false, false),
        (Outcome::Captured, "succeeded", true, false, false),
        (Outcome::Cancelled, "canceled", true, false, false),
        (Outcome::Unknown, "", true, false, false),
    ] {
        let payment = standing(outcome, status);
        let is = (
            card.is_to_cancel(&payment, late),
            debit.is_to_cancel(&payment, late),
        );
        assert_eq!(is, (of_card, of_debit), "{status} {late}");
    }
}

#[test]
fn a_debit_reported_after_it_was_given_up_counts_again() {
    for (mut funding, restored) in [
        (debited([claimed(), told(FAILED)]), true),
        (debited([claimed()]), false),
        (read([claimed(), told(FAILED)]), false),
    ] {
        funding.named("pi_1").unwrap();
        assert_eq!(funding.restored, restored);
        // What came late does not say that it goes on.
        funding.decided.clear();
        funding.saw(Seen::Authorized, None, AT).unwrap();
        assert_eq!(funding.decided.is_empty(), funding.has_failed());
    }
}

#[test]
fn a_bank_takes_no_new_refund_after_180_days() {
    let last = "2027-06-21T11:59:59.999Z";
    let over = "2027-06-21T12:00:00.000Z";
    let asked = asked::NewRefund {
        account: "acc_1",
        funding: "wfp_1",
        refund: "wfr_2",
        cents: 500,
    };
    let paid = || [claimed(), created(), told(CAPTURED)];
    let expired = Err(asked::Wrong::Rule("funding_bank_refund_expired"));
    assert_eq!(debited(paid()).request_refund(&asked, over), expired);
    assert_eq!(read(paid()).request_refund(&asked, over), Ok(()));
    let mut funding = debited(paid());
    assert_eq!(funding.request_refund(&asked, last), Ok(()));
    // One that was asked for in time is still the same one.
    assert_eq!(funding.request_refund(&asked, over), Ok(()));
    assert_eq!(decided(&mut funding).len(), 1);
}

#[test]
fn a_quote_stands_for_its_method() {
    let card = || object(quoted().payload);
    let with = |method: &str| {
        let mut quote = card();
        quote.insert("paymentMethodCategory".into(), method.into());
        quote
    };
    let conflict = Err(asked::Wrong::Rule("funding_identity_conflict"));
    assert_eq!(read([]).offer(card()), Ok(()));
    assert_eq!(read([]).offer(with("card")), Ok(()));
    assert_eq!(read([]).offer(with("bank-account")), conflict);
    assert_eq!(debited([]).offer(card()), conflict);
    assert_eq!(debited([]).offer(with("bank-account")), Ok(()));
}

#[test]
fn how_a_refund_stands_says_what_it_needs() {
    let ask = |reference: Option<&str>| Next::Ask {
        reference: reference.map(str::to_owned),
    };
    let known = json!({ "processorRefundReference": "re_1" });
    let named = with(&turned_down(), known.clone());
    let refused = json!({ "exception": "authority-refused" });
    for (status, more, next) in [
        ("intent", json!({ "reservationId": null }), Next::Reserve),
        ("reserved", json!({}), Next::Submit),
        ("submitting", json!({}), ask(None)),
        ("pending", known.clone(), ask(Some("re_1"))),
        ("unknown", json!({}), ask(None)),
        ("unknown", turned_down(), Next::Prove),
        ("unknown", named, ask(Some("re_1"))),
        ("success-awaiting-commit", known.clone(), Next::Settle),
        ("failure-awaiting-release", json!({}), Next::Settle),
        ("failure-awaiting-credit", known.clone(), Next::Settle),
        ("committed", known, Next::Settle),
        ("refused", json!({}), Next::Nothing),
        // An old refusal was recorded as an intent.
        ("intent", refused, Next::Nothing),
    ] {
        assert_eq!(refunding(status, more).next("wfr_1"), Ok(next), "{status}");
    }
    let intent = refunding("intent", json!({}));
    assert_eq!(intent.next("wfr_2"), Err(Refused));
}

#[test]
fn a_refund_is_asked_for_only_by_whoever_records_that_it_will_be() {
    let mut funding = refunding("intent", json!({ "reservationId": null }));
    assert_eq!(funding.claim("wfr_1", AT), Ok(None));
    funding.reserve("wfr_1", "rsv_1", AT).unwrap();
    let submission = Submission {
        intent: "pi_1".into(),
        cents: 500,
        key: "payments:wallet-funding:wfp_1:refund:wfr_1".into(),
    };
    assert_eq!(funding.claim("wfr_1", AT), Ok(Some(submission)));
    let submitting = json!({ "updatedAt": AT, "exception": "provider-outcome-unknown" });
    assert_eq!(
        decided(&mut funding),
        [
            recorded("reserved", json!({ "updatedAt": AT })),
            recorded("submitting", submitting)
        ]
    );
    assert_eq!(funding.claim("wfr_1", AT), Ok(None));
    assert_eq!(decided(&mut funding), []);
    // Without the money reserved for it, or for no amount, it is not asked for.
    for broken in [
        json!({ "reservationId": null }),
        json!({ "amount": "0.00" }),
        json!({ "amount": "5" }),
        json!({ "providerIdempotencyKey": "" }),
    ] {
        let mut funding = refunding("reserved", broken);
        assert_eq!(funding.claim("wfr_1", AT), Err(Refused));
    }
}

#[test]
fn money_set_aside_after_all_for_a_refused_refund_is_kept_for_an_operator() {
    let none = json!({ "reservationId": null });
    let mut funding = refunding("intent", none.clone());
    funding.except("wfr_1", REFUSED_BY_AUTHORITY, AT).unwrap();
    let refused = json!({ "updatedAt": AT, "exception": "authority-refused" });
    let refused = with(&none, refused);
    assert_eq!(decided(&mut funding), [recorded("refused", refused)]);
    funding.reserve("wfr_1", "rsv_1", AT).unwrap();
    let kept = json!({
        "reason": "reservation-after-refusal", "at": AT,
        "reservation": {
            "accountId": "acc_1", "fundingId": "wfp_1", "refundId": "wfr_1",
            "currencyCode": "usd", "amount": "5.00", "reservationId": "rsv_1",
        },
    });
    assert_eq!(decided(&mut funding), [(REFUND_ATTENTION_RECORDED, kept)]);
    funding.reserve("wfr_1", "rsv_1", LATE).unwrap();
    assert_eq!(decided(&mut funding), []);
    let mut reserved = refunding("reserved", json!({}));
    assert_eq!(reserved.reserve("wfr_1", "rsv_2", AT), Err(Refused));
}
#[test]
fn what_stripe_says_of_a_refund_is_recorded_with_where_it_said_so() {
    let mut funding = refunding("submitting", json!({}));
    let answered = funding.answered("wfr_1", "re_1", Status::Succeeded, AT);
    assert_eq!(answered, Ok(()));
    let paid = json!({
        "processorRefundReference": "re_1", "processorStatus": "succeeded",
        "outcomeEvidenceId": "response:re_1:succeeded", "updatedAt": AT,
    });
    let refunded = json!({
        "refundId": "wfr_1", "refundAmount": "5.00", "reservationId": "rsv_1",
        "processorRefundReference": "re_1",
        "factId": "payments.wallet-funding-refunded:wfp_1:wfr_1",
    });
    assert_eq!(
        decided(&mut funding),
        [
            recorded("success-awaiting-commit", paid),
            (REFUNDED, about("pi_1", AT, refunded))
        ]
    );

    let unknown = "provider-outcome-unknown";
    for (status, kept, exception) in [
        (Status::Failed, "failure-awaiting-release", None),
        (Status::Cancelled, "failure-awaiting-release", None),
        (Status::Pending, "pending", Some("refund-pending")),
        (Status::Unknown, "unknown", Some(unknown)),
    ] {
        let mut funding = refunding("submitting", json!({}));
        funding.looked_up("wfr_1", &found(500, status), AT).unwrap();
        let status = status.as_str();
        let now = json!({
            "processorRefundReference": "re_1", "processorStatus": status,
            "outcomeEvidenceId": format!("lookup:re_1:{status}"), "updatedAt": AT,
            "exception": exception,
        });
        assert_eq!(decided(&mut funding), [recorded(kept, now)]);
        assert_eq!(funding.exception("wfr_1"), Ok(exception));
        assert_eq!(funding.unknown("wfr_1"), Ok(kept == "unknown"));
    }
}

/// A refund whose success is on record.
fn paid_refund() -> Value {
    json!({
        "processorRefundReference": "re_1", "processorStatus": "succeeded",
        "outcomeEvidenceId": "lookup:re_1:succeeded",
    })
}

/// A refund whose failure is on record.
fn failed_refund() -> Value {
    json!({
        "processorRefundReference": "re_1", "processorStatus": "failed",
        "outcomeEvidenceId": "lookup:re_1:failed",
    })
}

fn owed(how: How) -> Owed {
    let money = Money {
        account: "acc_1".into(),
        cents: 500,
    };
    Owed {
        money,
        reservation: "rsv_1".into(),
        how,
    }
}

#[test]
fn a_paid_refund_that_fails_is_owed_back_as_a_credit() {
    for status in ["success-awaiting-commit", "committed"] {
        let mut funding = refunding(status, paid_refund());
        let failed = Refund {
            failure_reason: Some("lost_or_stolen_card".into()),
            failure_transaction: Some("txn_1".into()),
            ..found(500, Status::Failed)
        };
        funding.looked_up("wfr_1", &failed, AT).unwrap();
        let failure = json!({
            "updatedAt": AT,
            "failure": {
                "reason": "lost_or_stolen_card", "balanceTransactionReference": "txn_1",
            },
        });
        let fact = json!({
            "refundId": "wfr_1", "refundAmount": "5.00", "reservationId": "rsv_1",
            "processorRefundReference": "re_1",
            "factId": "payments.wallet-funding-refund-failed:wfp_1:wfr_1",
            "failureReason": "lost_or_stolen_card",
            "failureBalanceTransactionReference": "txn_1",
        });
        let now = with(&failed_refund(), failure);
        assert_eq!(
            decided(&mut funding),
            [
                recorded("failure-awaiting-credit", now),
                (REFUND_FAILED, about("pi_1", AT, fact))
            ]
        );
        let how = How::Credit {
            reference: "re_1".into(),
            reason: Some("lost_or_stolen_card".into()),
            transaction: Some("txn_1".into()),
        };
        assert_eq!(funding.owed("wfr_1"), Ok(Some(owed(how))));
    }
}

#[test]
fn a_success_after_a_failure_holds_the_money_until_stripe_was_asked() {
    let failed = failed_refund();
    let report = "response:re_1:succeeded";
    let open = json!({ "unverifiedSuccess": { "evidenceId": report, "at": AT } });
    let open = with(&failed, open);
    let closed = with(&failed, json!({ "unverifiedSuccess": null }));
    for status in ["failure-awaiting-release", "released", "credited"] {
        let mut funding = refunding(status, failed.clone());
        let answered = funding.answered("wfr_1", "re_1", Status::Succeeded, AT);
        assert_eq!(answered, Ok(()));
        assert_eq!(decided(&mut funding), [recorded(status, open.clone())]);
        assert_eq!(funding.owed("wfr_1"), Ok(None));
        let question = Some(("re_1".to_owned(), report.to_owned()));
        assert_eq!(funding.unverified("wfr_1"), Ok(question));
        // Reported again it is the same question.
        let again = found(500, Status::Succeeded);
        funding.looked_up("wfr_1", &again, LATE).unwrap();
        assert_eq!(decided(&mut funding), []);

        for (says, closes) in [
            (Status::Failed, true),
            (Status::Cancelled, true),
            (Status::Pending, false),
            (Status::Unknown, false),
        ] {
            let mut funding = refunding(status, open.clone());
            let checked = funding.checked("wfr_1", report, &found(500, says), LATE);
            assert_eq!(checked, Ok(closes));
            let events = closes.then(|| recorded(status, closed.clone()));
            assert_eq!(decided(&mut funding), Vec::from_iter(events));
        }
        // It was paid after all: nobody frees or credits its money now but a person.
        let mut funding = refunding(status, open.clone());
        assert_eq!(funding.checked("wfr_1", report, &again, LATE), Ok(true));
        let events = decided(&mut funding);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].0, REFUND_ATTENTION_RECORDED);
        assert_eq!(events[0].1["reason"], "refund_terminal_outcome_conflict");
        assert_eq!(events[1], recorded(status, closed.clone()));
        assert_eq!(funding.owed("wfr_1"), Ok(None));
        let contradicted = Some("refund-failure-contradicted");
        let waits = contradicted.filter(|_| status == "failure-awaiting-release");
        assert_eq!(funding.exception("wfr_1"), Ok(waits));
        // One reported since is still open.
        let mut funding = refunding(status, open.clone());
        let earlier = "lookup:re_1:succeeded";
        let says = found(500, Status::Failed);
        assert_eq!(funding.checked("wfr_1", earlier, &says, LATE), Ok(false));
        assert_eq!(decided(&mut funding), []);
    }
}

#[test]
fn only_an_invalid_request_that_stripe_names_says_a_refund_will_never_be_made() {
    assert!(definite(&rejection()));
    let changes: [fn(&mut Rejection); 7] = [
        |it| it.status = 402,
        |it| it.kind = Some("idempotency_error".into()),
        |it| it.kind = None,
        |it| it.request_id = None,
        |it| it.request_id = Some(String::new()),
        |it| it.code = Some("idempotency_key_in_use".into()),
        |it| it.code = Some("lock_timeout".into()),
    ];
    for change in changes {
        let mut unsure = rejection();
        change(&mut unsure);
        assert!(!definite(&unsure), "{unsure:?}");
        let mut funding = refunding("submitting", json!({}));
        assert_eq!(funding.reject("wfr_1", &unsure, AT), Err(Refused));
    }
    let mut funding = refunding("submitting", json!({}));
    funding.reject("wfr_1", &rejection(), QUOTED_AT).unwrap();
    assert_eq!(decided(&mut funding), [recorded("unknown", turned_down())]);
    assert_eq!(funding.next("wfr_1"), Ok(Next::Prove));
    // It is on record already.
    funding.reject("wfr_1", &rejection(), AT).unwrap();
    assert_eq!(decided(&mut funding), []);
}

#[test]
fn a_refund_stripe_refused_frees_its_money_only_if_the_list_explains_the_rest() {
    // Beside `wfr_1`, for 5.00, this funding of 25.00 paid 20.00 back.
    let funding = |more: &Value| {
        let paid = with(&paid_refund(), json!({ "amount": "20.00" }));
        let paid = refund("wfr_2", "committed", paid);
        let more = with(&turned_down(), more.clone());
        let refused = refund("wfr_1", "unknown", more);
        let refunds = [refused, paid].map(|refund| fact(REFUND_OPERATION_RECORDED, refund));
        let before = [claimed(), created(), told(CAPTURED)];
        read(before.into_iter().chain(refunds))
    };
    let own = |cents| listed("re_2", Some("wfr_2"), cents);
    let mut ended = listed("re_x", None, 100);
    ended.status = "canceled".into();
    let taken_off = json!({ "outsideSettlement": {
        "settledAt": AT, "refunds": [{ "processorRefundReference": "re_x", "amount": "1.00" }],
    } });
    let freed =
        |by: &str, at: &str| json!({ "absenceEvidenceId": by, "updatedAt": at, "exception": null });
    for (more, list) in [
        (json!({}), vec![]),
        (json!({}), vec![own(2000)]),
        (json!({}), vec![own(2000), ended]),
        (taken_off, vec![listed("re_x", None, 100)]),
    ] {
        let mut funding = funding(&more);
        funding.not_made("wfr_1", "list:1", &list, AT).unwrap();
        let after = with(&with(&turned_down(), more), freed("list:1", AT));
        let after = recorded("failure-awaiting-release", after);
        assert_eq!(decided(&mut funding), [after]);
        let how = How::ReleaseRejected {
            request: "req_1".into(),
            code: "charge_already_refunded".into(),
            absence: "list:1".into(),
        };
        assert_eq!(funding.owed("wfr_1"), Ok(Some(owed(how))));
    }

    let (mut euros, mut unread, mut borrowed) = (own(2000), own(2000), own(2000));
    euros.currency = Some("eur".into());
    unread.amount = None;
    borrowed.purpose = None;
    let foreign = |reference: &str, amount: &str| {
        json!([{
            "processorRefundReference": reference, "amount": amount, "currencyCode": "usd",
            "status": "succeeded",
        }])
    };
    for (refund, others, total) in [
        (
            listed("re_x", None, 100),
            foreign("re_x", "1.00"),
            json!("1.00"),
        ),
        (borrowed, foreign("re_2", "20.00"), json!("20.00")),
        (own(2001), json!([]), json!("20.01")),
        (euros, json!([]), Value::Null),
        (unread, json!([]), Value::Null),
    ] {
        let mut funding = funding(&json!({}));
        let list = [refund];
        funding.not_made("wfr_1", "list:1", &list, AT).unwrap();
        let held = json!({
            "updatedAt": AT, "exception": "create-rejected-unknown-live-refund",
            "otherRefunds": {
                "foreignRefunds": others, "liveRefundTotal": total,
                "evidenceId": "list:1", "at": AT,
            },
        });
        let held = with(&turned_down(), held);
        assert_eq!(decided(&mut funding), [recorded("unknown", held.clone())]);
        // The same list later is the same; one without them frees it.
        funding.not_made("wfr_1", "list:2", &list, LATE).unwrap();
        assert_eq!(decided(&mut funding), []);
        funding.not_made("wfr_1", "list:3", &[], LATE).unwrap();
        let after = with(&held, freed("list:3", LATE));
        let after = with(&after, json!({ "otherRefunds": null }));
        let after = recorded("failure-awaiting-release", after);
        assert_eq!(decided(&mut funding), [after]);
    }
    // Nothing says that one which was not refused was never made.
    for (status, more) in [
        ("unknown", json!({})),
        ("submitting", turned_down()),
        ("unknown", with(&turned_down(), paid_refund())),
    ] {
        let mut funding = refunding(status, more);
        let proved = funding.not_made("wfr_1", "list:1", &[], AT);
        assert_eq!(proved, Err(Refused));
    }
}

#[test]
fn a_refund_the_list_shows_although_it_ended_is_kept_for_an_operator() {
    let paid = listed("re_1", Some("wfr_1"), 500);
    let mut waiting = paid.clone();
    waiting.status = "requires_action".into();
    for (more, refund, said) in [
        (json!({}), paid.clone(), "succeeded"),
        (json!({}), waiting.clone(), "unknown"),
        (failed_refund(), paid, "succeeded"),
    ] {
        let mut funding = refunding("released", more);
        let list = [refund];
        funding.not_made("wfr_1", "list:1", &list, AT).unwrap();
        let attention = json!({
            "reason": "refund_terminal_outcome_conflict",
            "observation": {
                "refundId": "wfr_1", "processorRefundReference": "re_1", "amount": "5.00",
                "currencyCode": "usd", "status": said, "evidenceId": "list:1", "at": AT,
            },
        });
        let kept = [(REFUND_ATTENTION_RECORDED, attention)];
        assert_eq!(decided(&mut funding), kept);
        funding.not_made("wfr_1", "list:2", &list, LATE).unwrap();
        assert_eq!(decided(&mut funding), []);
    }
    for list in [vec![], vec![waiting]] {
        let mut funding = refunding("released", failed_refund());
        funding.not_made("wfr_1", "list:1", &list, AT).unwrap();
        assert_eq!(decided(&mut funding), []);
    }
}

#[test]
fn settlement_is_asked_for_what_a_refund_s_end_owes_and_only_once() {
    let ended = |cancelled, evidence: &str| How::ReleaseEnded {
        cancelled,
        evidence: evidence.into(),
    };
    let committed = How::Commit {
        reference: "re_1".into(),
    };
    let credited = How::Credit {
        reference: "re_1".into(),
        reason: None,
        transaction: None,
    };
    let called_off = json!({
        "processorStatus": "cancelled", "outcomeEvidenceId": "lookup:re_1:cancelled",
    });
    let called_off = with(&failed_refund(), called_off);
    let (paid, unpaid) = ("success-awaiting-commit", "failure-awaiting-release");
    let uncredited = "failure-awaiting-credit";
    let failed = ended(false, "lookup:re_1:failed");
    let cancelled = ended(true, "lookup:re_1:cancelled");
    for (status, more, how, then) in [
        (paid, paid_refund(), committed.clone(), "committed"),
        (unpaid, failed_refund(), failed, "released"),
        (unpaid, called_off, cancelled, "released"),
        (uncredited, failed_refund(), credited, "credited"),
    ] {
        let mut funding = refunding(status, more.clone());
        assert_eq!(funding.owed("wfr_1"), Ok(Some(owed(how.clone()))));
        funding.paid_up("wfr_1", &how, AT).unwrap();
        let done = with(&more, json!({ "updatedAt": AT }));
        assert_eq!(decided(&mut funding), [recorded(then, done)]);
        assert_eq!(funding.owed("wfr_1"), Ok(None));
        funding.paid_up("wfr_1", &how, LATE).unwrap();
        assert_eq!(decided(&mut funding), []);
    }
    // It failed while Settlement took its money: the credit is still owed.
    let mut funding = refunding(uncredited, failed_refund());
    funding.paid_up("wfr_1", &committed, AT).unwrap();
    assert_eq!(decided(&mut funding), []);
    let mut funding = refunding("released", failed_refund());
    assert_eq!(funding.paid_up("wfr_1", &committed, AT), Err(Refused));
    // An end without what proves it is nobody's.
    let unreserved = with(&paid_refund(), json!({ "reservationId": null }));
    let named = json!({ "processorRefundReference": "re_1" });
    for (status, more) in [
        (paid, json!({})),
        (unpaid, json!({})),
        (uncredited, named),
        (paid, unreserved),
    ] {
        assert_eq!(refunding(status, more).owed("wfr_1"), Err(Refused));
    }
}
#[test]
fn an_answer_that_did_not_come_leaves_a_refund_to_be_looked_for() {
    let mut funding = refunding("submitting", json!({}));
    funding.except("wfr_1", UNKNOWN_AT_PROVIDER, AT).unwrap();
    let unknown = json!({ "updatedAt": AT, "exception": "provider-outcome-unknown" });
    assert_eq!(decided(&mut funding), [recorded("unknown", unknown)]);
    // Said again it changes nothing.
    funding.except("wfr_1", UNKNOWN_AT_PROVIDER, LATE).unwrap();
    assert_eq!(decided(&mut funding), []);
    for status in ["committed", "released", "credited", "refused"] {
        let mut funding = refunding(status, json!({}));
        funding.except("wfr_1", NO_AUTHORITY, AT).unwrap();
        assert_eq!(decided(&mut funding), []);
    }
    // Settlement refuses to set money aside, and nothing else.
    let mut funding = refunding("reserved", json!({}));
    funding.except("wfr_1", REFUSED_BY_AUTHORITY, AT).unwrap();
    assert_eq!(decided(&mut funding), []);
    funding.except("wfr_1", NO_AUTHORITY, AT).unwrap();
    let left = json!({ "updatedAt": AT, "exception": "authority-unavailable" });
    assert_eq!(decided(&mut funding), [recorded("reserved", left)]);
}

#[test]
fn an_answer_that_contradicts_a_refund_is_kept_once_and_changes_nothing() {
    let known = json!({ "processorRefundReference": "re_1" });
    let other = json!({ "processorRefundReference": "re_2" });
    let unreserved = json!({ "reservationId": null });
    let (paid, waits) = (Status::Succeeded, Status::Pending);
    let observation = "refund_observation_conflict";
    let reference = "refund_provider_reference_conflict";
    let early = "refund_submission_required";
    let ended = "refund_terminal_outcome_conflict";
    for (status, more, cents, said, reason) in [
        ("pending", known, 499, paid, observation),
        ("pending", other, 500, paid, reference),
        ("submitting", unreserved, 500, paid, early),
        ("reserved", json!({}), 500, paid, early),
        // Stripe refused to make it, and yet it is under way.
        ("released", turned_down(), 500, waits, ended),
    ] {
        let mut funding = refunding(status, more.clone());
        let says = found(cents, said);
        funding.looked_up("wfr_1", &says, AT).unwrap();
        let said = said.as_str();
        let attention = json!({
            "reason": reason,
            "observation": {
                "refundId": "wfr_1", "processorRefundReference": "re_1",
                "amount": money(cents), "currencyCode": "usd", "status": said,
                "evidenceId": format!("lookup:re_1:{said}"), "at": AT,
            },
        });
        let kept = [(REFUND_ATTENTION_RECORDED, attention)];
        assert_eq!(decided(&mut funding), kept);
        // The same said later is the same.
        funding.looked_up("wfr_1", &says, LATE).unwrap();
        assert_eq!(decided(&mut funding), []);
        let unchanged = refund("wfr_1", status, more);
        assert_eq!(funding.state["refunds"]["wfr_1"], unchanged);
    }
    // What agrees with how it ended, or comes late, changes nothing either.
    let unpaid = "failure-awaiting-release";
    for (status, more, said) in [
        ("success-awaiting-commit", paid_refund(), paid),
        ("committed", paid_refund(), waits),
        (unpaid, failed_refund(), Status::Cancelled),
        ("released", failed_refund(), Status::Unknown),
        ("credited", failed_refund(), Status::Failed),
    ] {
        let mut funding = refunding(status, more);
        funding.looked_up("wfr_1", &found(500, said), AT).unwrap();
        assert_eq!(decided(&mut funding), []);
    }
}

#[test]
fn refunds_come_in_the_order_they_were_first_recorded() {
    let recorded =
        |id: &str, status: &str| fact(REFUND_OPERATION_RECORDED, refund(id, status, json!({})));
    let funding = read([
        claimed(),
        created(),
        told(CAPTURED),
        recorded("wfr_b", "intent"),
        recorded("wfr_a", "intent"),
        recorded("wfr_b", "reserved"),
    ]);
    assert_eq!(funding.refunds(), ["wfr_b", "wfr_a"]);
}

#[test]
fn facts_nobody_writes_are_refused() {
    let unknown = [quoted(), fact("payments.wallet-funding-lost", json!({}))];
    assert_eq!(Funding::read(&unknown), Err(Refused));
    assert_eq!(Funding::read(&[fact(QUOTED, json!([]))]), Err(Refused));
    let nameless = fact(REFUND_OPERATION_RECORDED, refund("", "intent", json!({})));
    assert_eq!(Funding::read(&[quoted(), nameless]), Err(Refused));
}

#[test]
fn the_facts_and_words_are_the_incumbent_s() {
    let domain = include_str!("../../../domain/domain.ts");
    for kind in [
        AUTHORIZED,
        CANCELLED,
        CAPTURED,
        CREATED,
        FAILED,
        REFUND_ATTENTION_RECORDED,
        REFUND_FAILED,
        REFUND_OPERATION_RECORDED,
        REFUNDED,
    ] {
        assert!(domain.contains(&format!("type: \"{kind}\"")), "{kind}");
    }
    let reasons = ["provider_failed", "stale_pending", "never_created"];
    for reason in reasons.into_iter().chain(BANK_FAILURES) {
        assert!(domain.contains(&format!("\"{reason}\"")), "{reason}");
    }
    let operation = include_str!("../../../domain/refund-operation.ts");
    let known = operation
        .split("exception:")
        .nth(1)
        .and_then(|rest| rest.split("| null;").next());
    let known: Vec<_> = known.unwrap().split('"').skip(1).step_by(2).collect();
    assert_eq!(known.len(), 8);
    for exception in known {
        let funding = refunding("unknown", json!({ "exception": exception }));
        assert_eq!(funding.exception("wfr_1"), Ok(Some(exception)));
    }
    let odd = refunding("unknown", json!({ "exception": "lost" }));
    assert_eq!(odd.exception("wfr_1"), Err(Refused));
    for conflict in [
        "refund_observation_conflict",
        "refund_provider_reference_conflict",
        "refund_submission_required",
        "refund_terminal_outcome_conflict",
    ] {
        assert!(operation.contains(&format!("return \"{conflict}\";")));
    }
    let runtime = include_str!("../../runtime.ts");
    let day = "const FUNDING_WAIT_MS = 24 * 60 * 60 * 1000;";
    assert!(runtime.contains(day) && PATIENCE_MS == 86_400_000);
    for note in [
        "funding-intent-missing",
        "funding-provider-amount-mismatch",
        "funding-provider-money-returned",
        "funding-provider-outcome-unknown",
        "refund-failure-contradicted",
        "refund-provider-outcome-unknown",
        "refund-success-after-failure-unverified",
    ] {
        assert!(runtime.contains(&format!("\"{note}\"")), "{note}");
    }
}

#[cfg(feature = "native-postgres")]
mod sql {
    use crate::postgres::{returned::*, *};
    use chase_sets_stripe::{LIMIT, refunds::LOOKUP};

    #[test]
    fn the_statements_are_the_incumbent_s() {
        let runtime = include_str!("../../runtime.ts").replace("\r\n", "\n");
        assert!(runtime.contains(&format!("`{UNSETTLED}`")));
        assert!(runtime.contains(&format!("\"{RECONCILED}\"")));
        let queries = include_str!("../../../read-model/queries.ts");
        assert!(queries.contains(&format!("\"{RELEASE}\"")));
        assert!(queries.contains(&format!("\"{RESTORE}\"")));
        let queries = queries.replace("\r\n", "\n");
        assert!(queries.contains(&format!("`{DUE}`")));
        // The driver sends a text as a text.
        let schedule = SCHEDULE.replace("$2::text::", "$2::");
        assert!(queries.contains(&format!("`{schedule}`")));
        for (name, is) in [
            ("RETURNED_MONEY_CHECK_DAYS", DAYS),
            ("RETURNED_MONEY_CHECK_HOURS", AFTER_AN_ANSWER),
            ("RETURNED_MONEY_RETRY_HOURS", AFTER_NONE),
        ] {
            assert!(queries.contains(&format!("const {name} = {is};")), "{name}");
        }
        for (name, is) in [
            ("RETURNED_MONEY_CHECKS_PER_PASS", PER_PASS),
            ("RETURNED_MONEY_UNANSWERED_PER_PASS", UNANSWERED as i64),
        ] {
            assert!(runtime.contains(&format!("const {name} = {is};")), "{name}");
        }
    }

    #[test]
    /// JOB_FAILURE in the worker: two to four words of two to twenty letters.
    fn every_reason_is_short_enough_for_the_worker_s_log() {
        let notes = crate::refund::EXCEPTIONS.into_iter().chain([
            "funding-intent-missing",
            "funding-provider-amount-mismatch",
            "funding-provider-money-returned",
            "funding-provider-outcome-unknown",
            "refund-failure-contradicted",
            "refund-provider-outcome-unknown",
            "refund-success-after-failure-unverified",
            "time-spent",
            NOBODY_KNOWS,
            "funding_dispute_evidence_incomplete",
            crate::reported::OUTCOME_CONFLICT,
            "refund_observation_conflict",
            "refund_provider_reference_conflict",
            "refund_submission_required",
            "refund_terminal_outcome_conflict",
        ]);
        for note in notes {
            let logged = logged(note);
            let words: Vec<_> = logged.split('-').collect();
            assert!((2..=4).contains(&words.len()), "{note}");
            for word in words {
                assert!((2..=20).contains(&word.len()), "{note}");
                assert!(word.bytes().all(|byte| byte.is_ascii_lowercase()), "{note}");
            }
        }
    }

    #[test]
    fn what_waits_for_a_person_is_counted_as_the_operator_read_counts_it() {
        let plain = |sql: &str| sql.split_whitespace().collect::<Vec<_>>().join(" ");
        let read = plain(include_str!("../../refund-attention.ts"));
        let counts = plain(ATTENTION);
        let unanswered = "WHERE c.returned_money_unanswered_since <= now() - interval '";
        assert!(read.contains(&format!(
            "{unanswered}${{RETURNED_MONEY_UNKNOWN_HOURS}} hours'"
        )));
        assert!(read.contains("const RETURNED_MONEY_UNKNOWN_HOURS = 6;"));
        assert!(read.contains(&format!("RETURNED_MONEY_UNKNOWN = \"{NOBODY_KNOWS}\";")));
        assert!(counts.contains(&format!("{unanswered}6 hours'")));
        for clause in [
            "jsonb_array_elements(COALESCE(p.state->'refundAttention', '[]'::jsonb))",
            "jsonb_each(COALESCE(p.state->'refunds', '{}'::jsonb)) r",
            "r.value->>'exception' = 'create-rejected-unknown-live-refund'",
            "r.value->'recheck'->>'at' >= COALESCE(r.value->'otherRefunds'->>'at', r.value->>'updatedAt')",
            "jsonb_typeof(r.value->'rejection') = 'object' AND r.value->>'rejectedAt' >=",
        ] {
            assert!(read.contains(clause) && counts.contains(clause), "{clause}");
        }
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_leaves_time_to_record_the_last_answer() {
        let schedule = WalletFundingReconciliation::SCHEDULE;
        assert!(schedule.valid());
        let worker = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
        assert!(worker.contains(&format!("\"{}\"", schedule.name)));
        // How a payment stands and its cancellation, then one refund's request or list.
        assert!(STARTING + 2 * LIMIT < schedule.pass_timeout);
        assert!(REFUNDING + LOOKUP < schedule.pass_timeout);
        assert!(REFUNDING < CHECKING && CHECKING + LIMIT < schedule.pass_timeout);
    }

    #[test]
    fn a_refund_is_asked_for_in_the_incumbent_s_words() {
        let runtime = include_str!("../../runtime.ts");
        for words in [
            "purpose: \"wallet-funding\",",
            "orderIds: [],",
            "reason: \"Wallet Funding Refund\",",
            "idempotencyKey: operation.providerIdempotencyKey,",
        ] {
            assert!(runtime.contains(words), "{words}");
        }
    }
}
