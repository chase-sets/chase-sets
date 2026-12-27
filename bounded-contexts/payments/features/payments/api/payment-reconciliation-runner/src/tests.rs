use super::*;
use chase_sets_stripe::payments::Kind;

/// When Stripe was first asked for the payment, and two times it was looked at since.
const ASKED: &str = "2026-12-24T12:00:00.000Z";
const AT: &str = "2026-12-24T12:20:00.000Z";
const LATER: &str = "2026-12-24T12:25:00.000Z";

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
        let mismatch = payment.capture_mismatch(&seen).map(|why| why.code);
        assert_eq!(mismatch, code, "{:?}", (seen.amount, seen.returned));
        assert_eq!(payment.mismatch(&seen), None);
        // Only a capture is compared.
        let open = payments::Payment {
            outcome: Outcome::Failed,
            ..seen
        };
        assert_eq!(payment.capture_mismatch(&open), None);
    }
    // What is returned of a recorded one has its own facts.
    let paid = read([created(), then(CAPTURED)]);
    assert_eq!(paid.capture_mismatch(&returned(Returned::All)), None);
    // An amount this does not read is nobody's.
    let mut odd = created();
    odd.payload["processorAmount"] = "21.030".into();
    let mismatch = read([odd]).capture_mismatch(&own()).unwrap();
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
fn a_payment_that_was_never_one_is_told_from_one_that_failed() {
    assert!(read([recorded("saved"), rejected(json!("pi_1"))]).rejected());
    // One that Stripe made and declined later was a payment.
    assert!(!read([created(), then(FAILED)]).rejected());
    let mut credit = created();
    credit.payload["processorPaymentKind"] = BALANCE_CREDIT.into();
    assert!(read([credit]).by_credit());
}

/// `tryMoneyToCents`.
#[test]
fn an_amount_is_read_as_the_incumbent_reads_it() {
    for (amount, read) in [
        ("21.03", Some(2103)),
        ("\u{feff}21.03\n", Some(2103)),
        ("21.3", Some(2130)),
        ("021", Some(2100)),
        ("9999999999.99", Some(999_999_999_999)),
        ("10000000000.00", None),
        ("99999999999999999999", None),
        ("21.", None),
        (".03", None),
        ("21.030", None),
        ("21.0.3", None),
        ("-1.00", None),
        ("+1.00", None),
        ("1,000.00", None),
        ("2 1", None),
        ("", None),
    ] {
        assert_eq!(cents(amount), read, "{amount:?}");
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
    let to_end = "";
    let queries: &[(&str, &str, u64)] = &[
        (
            "export async function listPaymentIdsForOrderDeadline(",
            "export async function getCapturedPaymentByOrderId(",
            0x0d53_afd9_16f1_613c,
        ),
        (
            "export async function markPaymentCreationReservationInactive(",
            "export async function recordReservationHoldIntent(",
            0x343d_daae_518e_3b68,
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
        ("export const evolvePayment", to_end, 0xafec_fceb_6eee_e18a),
    ];
    let runtime: &[(&str, &str, u64)] = &[
        (
            "function paymentCommandFromProviderResult(",
            "const checkoutRecoverySource",
            0x7e5f_53e9_bc7b_539f,
        ),
        (
            "  async function applyProviderPaymentResult(",
            "  async function lookupPaymentForReconciliation(",
            0x6e71_e7dc_021a_54b5,
        ),
        (
            "    async reconcileOrderPaymentBeforeDeadline(",
            "    submitDisputeEvidence:",
            0xc3c0_df4b_344f_d8fe,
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
    for (source, parts) in [
        (include_str!("../../../read-model/queries.ts"), queries),
        (include_str!("../../../domain/domain.ts"), domain),
        (include_str!("../../runtime.ts"), runtime),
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
        PAID_OTHERWISE,
        STILL_PENDING,
    ] {
        let words = format!("\"{}\"", reason.words);
        assert!(runtime.contains(&words), "{words}");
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
        let types = ["::text::timestamptz", "::text::jsonb", "::text", "::int"];
        let bare = statement.split_whitespace().collect::<String>();
        types
            .iter()
            .fold(bare, |bare, named| bare.replace(named, ""))
    }

    #[test]
    fn what_changes_a_row_is_the_incumbent_s() {
        let queries = bare(&plain(include_str!("../../../read-model/queries.ts")));
        for statement in [RESERVATION_OVER, HELD_BY_ANOTHER, HOLD_AGAIN] {
            let bare = format!("`{}`", bare(statement));
            assert!(queries.contains(&bare), "{statement}");
        }
    }

    #[test]
    fn what_stripe_did_is_known_before_the_pass_ends() {
        assert!(ASKING + LIMIT <= ANSWERED);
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
            include_str!("postgres/deadline.rs"),
            include_str!("postgres/payments.rs"),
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
        assert!(codes > 30, "{codes}");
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
        let worker = include_str!(
            "../../../../../../../infrastructure/platform-runtime/projection-socket.ts"
        );
        assert!(worker.contains("|[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:"));
    }
}
