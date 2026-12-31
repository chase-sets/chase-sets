use super::*;

const AT: &str = "2026-12-24T12:00:00.000Z";
const ASKED: &str = "2026-12-24T11:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "settlement.payout-pay_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn with(mut of: Value, more: Value) -> Value {
    let more = more.as_object().unwrap().clone();
    of.as_object_mut().unwrap().extend(more);
    of
}

fn request(more: Value) -> Fact {
    let payload = json!({
        "payoutId": "pay_1",
        "accountId": "acc_1",
        "amount": "25.00",
        "requestedAmount": "25.00",
        "feeAmount": "0.50",
        "netAmount": "24.50",
        "currencyCode": "usd",
        "destinationReference": null,
        "note": null,
        "notificationEmail": null,
        "requestedAt": ASKED,
    });
    fact(REQUESTED, with(payload, more))
}

fn read<const N: usize>(then: [Fact; N]) -> Payout {
    let history: Vec<_> = [request(json!({}))].into_iter().chain(then).collect();
    Payout::read(&history).unwrap().unwrap()
}

/// What Stripe's names for it say.
fn told(transfer: Value, payout: Value, status: Value) -> Value {
    json!({
        "payoutId": "pay_1",
        "providerTransferReference": transfer,
        "providerPayoutReference": payout,
        "providerStatus": status,
    })
}

fn referenced(transfer: Value, payout: Value, status: Value) -> Fact {
    let payload = with(told(transfer, payout, status), json!({ "recordedAt": AT }));
    fact(PROVIDER_REFERENCES_RECORDED, payload)
}

fn sent() -> Fact {
    let payload = told(json!("tr_1"), json!("po_1"), json!("pending"));
    fact(IN_TRANSIT_RECORDED, with(payload, json!({ "sentAt": AT })))
}

fn completed() -> Fact {
    fact(COMPLETED, json!({ "providerStatus": "paid" }))
}

fn failed() -> Fact {
    fact(FAILED, json!({ "providerStatus": "failed" }))
}

fn failed_for(cause: &str) -> Fact {
    let payload = json!({ "providerStatus": "failed", "cause": cause });
    fact(FAILED, payload)
}

fn returned<'a>(payout: &'a str) -> Failure<'a> {
    Failure {
        reported: Some(payout),
        reason: Some("Account closed."),
        status: "failed",
        code: Some("account_closed"),
        message: Some("Account closed."),
        cause: Some(Cause::PayoutFailed),
    }
}

#[test]
fn a_payout_is_what_its_history_says() {
    assert_eq!(Payout::read(&[]), Ok(None));
    let new = read([]);
    let expected = Payout {
        id: "pay_1".into(),
        account: "acc_1".into(),
        net: "24.50".into(),
        cents: 2450,
        requested: "25.00".into(),
        fee: "0.50".into(),
        requested_at: ASKED.into(),
        status: Status::Requested,
        transfer: None,
        payout: None,
        refusal: None,
        provider_status: None,
        email: Some(Value::Null),
    };
    assert_eq!(new, expected);
    // Before there were fees, a request had one amount.
    let mut old = request(json!({}));
    for field in [
        "requestedAmount",
        "feeAmount",
        "netAmount",
        "notificationEmail",
    ] {
        old.payload.as_object_mut().unwrap().remove(field);
    }
    let old = Payout::read(&[old]).unwrap().unwrap();
    let amounts = (&*old.requested, &*old.fee, &*old.net, old.cents, &old.email);
    assert_eq!(amounts, ("25.00", "0.00", "25.00", 2500, &None));

    // A later fact that names less takes nothing back.
    let null = || Value::Null;
    let both = read([
        referenced(json!("tr_1"), null(), json!("created")),
        referenced(null(), json!("po_1"), null()),
    ]);
    assert_eq!(both.status, Status::Requested);
    assert_eq!(
        (both.transfer.as_deref(), both.payout.as_deref()),
        (Some("tr_1"), Some("po_1"))
    );
    assert_eq!(both.provider_status.as_deref(), Some("created"));
    for (then, status, active) in [
        (vec![sent()], Status::InTransit, true),
        (vec![sent(), completed()], Status::Completed, false),
        (vec![failed()], Status::Failed, false),
        (vec![sent(), completed(), failed()], Status::Failed, false),
    ] {
        let history: Vec<_> = [request(json!({}))].into_iter().chain(then).collect();
        let payout = Payout::read(&history).unwrap().unwrap();
        assert_eq!((payout.status, payout.active()), (status, active));
    }

    // Only a refusal is needed later. A failure at the bank is asked about again.
    for (then, refusal) in [
        (failed_for("transfer-refused"), Some(Cause::TransferRefused)),
        (failed_for("payout-refused"), Some(Cause::PayoutRefused)),
        (failed_for("payout-failed"), None),
        (failed_for("forgotten"), None),
        (failed(), None),
    ] {
        assert_eq!(read([then]).refusal, refusal);
    }

    // Nothing is done from a history that cannot be read whole.
    for (history, why) in [
        (vec![sent()], UNREADABLE),
        (
            vec![
                request(json!({})),
                fact("settlement.payout.paused", json!({})),
            ],
            UNREADABLE,
        ),
        (vec![request(json!({ "netAmount": "24.505" }))], UNREADABLE),
        (vec![request(json!({ "netAmount": "0.00" }))], UNREADABLE),
        (vec![request(json!({ "netAmount": "-1.00" }))], UNREADABLE),
        (vec![request(json!({ "accountId": 4 }))], UNREADABLE),
        (vec![request(json!({ "currencyCode": "cad" }))], NOT_USD),
    ] {
        assert_eq!(Payout::read(&history), Err(why));
    }
    assert_eq!(new.earliest(), Ok(1_798_023_600));
    let undated = Payout::read(&[request(json!({ "requestedAt": "soon" }))]);
    let undated = undated.unwrap().unwrap();
    assert_eq!(undated.earliest(), Err(UNREADABLE));
    // It was requested an hour before `AT`.
    for (payout, at, overdue) in [
        (&new, AT, false),
        (&new, "2026-12-24T12:00:00.001Z", true),
        (&new, "later", false),
        (&undated, AT, false),
    ] {
        assert_eq!(payout.overdue(at), overdue, "{at}");
    }
}

#[test]
fn what_stripe_calls_it_is_recorded_once() {
    let facts = |transfer, payout, status| {
        with(told(transfer, payout, status), json!({ "recordedAt": AT }))
    };
    let null = Value::Null;
    let new = read([]);
    let first = facts(json!("tr_1"), null.clone(), null.clone());
    let event = (PROVIDER_REFERENCES_RECORDED, first);
    assert_eq!(new.referenced(Some("tr_1"), None, None, AT), Some(event));
    let known = read([referenced(json!("tr_1"), null.clone(), null.clone())]);
    assert_eq!(known.referenced(Some("tr_1"), None, None, AT), None);
    let then = facts(json!("tr_1"), json!("po_1"), json!("pending"));
    let event = (PROVIDER_REFERENCES_RECORDED, then);
    let told = known.referenced(Some("tr_1"), Some("po_1"), Some("pending"), AT);
    assert_eq!(told, Some(event));
    let sent = read([sent()]);
    for (payout, status, new) in [
        (None, None, false),
        (Some("po_1"), None, false),
        (Some("po_1"), Some("pending"), false),
        (Some("po_1"), Some("paid"), true),
        (Some("po_2"), None, true),
    ] {
        let told = sent.referenced(Some("tr_1"), payout, status, AT);
        assert_eq!(told.is_some(), new, "{payout:?} {status:?}");
    }
}

#[test]
fn a_payout_is_sent_and_completed_as_the_incumbent_records_it() {
    let new = read([]);
    let amounts = json!({ "requestedAmount": "25.00", "feeAmount": "0.50", "netAmount": "24.50" });
    let payload = with(
        told(json!("tr_1"), json!("po_1"), json!("pending")),
        amounts.clone(),
    );
    let payload = with(payload, json!({ "sentAt": AT }));
    let event = (IN_TRANSIT_RECORDED, payload);
    assert_eq!(new.sent("tr_1", "po_1", "pending", AT), Some(event));
    let sent = read([sent()]);
    assert_eq!(sent.sent("tr_1", "po_1", "pending", AT), None);

    let payload = json!({
        "payoutId": "pay_1",
        "accountId": "acc_1",
        "providerStatus": "paid",
        "amount": "25.00",
        "notificationEmail": null,
        "completedAt": AT,
    });
    let payload = with(payload, amounts);
    let paid = (COMPLETED, payload);
    let complete = |payout: &Payout, reported| payout.completed(reported, "paid", AT);
    assert_eq!(complete(&sent, "po_1"), Ok(vec![paid.clone()]));
    // What it was paid with is kept, or nobody could say later what the bank returned.
    let named = json!({
        "payoutId": "pay_1",
        "providerTransferReference": null,
        "providerPayoutReference": "po_1",
        "providerStatus": null,
        "recordedAt": AT,
    });
    let named = (PROVIDER_REFERENCES_RECORDED, named);
    assert_eq!(complete(&new, "po_1"), Ok(vec![named.clone(), paid]));
    let unnamed = read([completed()]);
    assert_eq!(complete(&unnamed, "po_1"), Ok(vec![named]));
    let twice = read([sent_with("po_1"), completed()]);
    assert_eq!(complete(&twice, "po_1"), Ok(vec![]));
    for payout in [&sent, &twice] {
        assert_eq!(complete(payout, "po_2"), Err(ANOTHER_COMPLETION));
    }
    // An old request kept no address, and its completion says nothing of one.
    let mut old = request(json!({}));
    old.payload
        .as_object_mut()
        .unwrap()
        .remove("notificationEmail");
    let old = Payout::read(&[old]).unwrap().unwrap();
    let events = complete(&old, "po_1").unwrap();
    let (kind, payload) = events.last().unwrap();
    assert_eq!((*kind, payload.get("notificationEmail")), (COMPLETED, None));
}

/// Sent under this name of Stripe's.
fn sent_with(payout: &str) -> Fact {
    let mut sent = sent();
    sent.payload["providerPayoutReference"] = payout.into();
    sent
}

#[test]
fn what_is_recorded_of_a_payout_is_what_its_history_says_next() {
    let new = read([]);
    let events: Vec<_> = new
        .referenced(Some("tr_1"), Some("po_1"), Some("paid"), AT)
        .into_iter()
        .collect();
    let named = new.clone().after(&events).unwrap();
    assert_eq!(named.payout.as_deref(), Some("po_1"));
    let completed = named.completed("po_1", "paid", AT).unwrap();
    let kinds: Vec<_> = completed.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, [COMPLETED]);
    let done = named.after(&completed).unwrap();
    assert_eq!(done.status, Status::Completed);
    let refused = new.failed(&refusal(Cause::PayoutRefused, "No."), AT);
    let refused = new.after(&[refused.unwrap().unwrap()]).unwrap();
    let kept = (refused.status, refused.refusal);
    assert_eq!(kept, (Status::Failed, Some(Cause::PayoutRefused)));
}

#[test]
fn a_payout_fails_once_and_after_it_was_paid_only_when_the_bank_returns_it() {
    let expected = json!({
        "payoutId": "pay_1",
        "failureReason": "Account closed.",
        "providerStatus": "failed",
        "providerFailureCode": "account_closed",
        "providerFailureMessage": "Account closed.",
        "cause": "payout-failed",
        "requestedAmount": "25.00",
        "feeAmount": "0.50",
        "netAmount": "24.50",
        "failedAt": AT,
    });
    let expected = Ok(Some((FAILED, expected)));
    // The second was paid first.
    for payout in [read([sent()]), read([sent(), completed()])] {
        assert_eq!(payout.failed(&returned("po_1"), AT), expected);
        assert_eq!(payout.failed(&returned("po_2"), AT), Err(ANOTHER_PAYOUT));
    }
    // Stripe may tell before anyone recorded what it calls the payout.
    assert_eq!(read([]).failed(&returned("po_1"), AT), expected);
    let unnamed = read([completed()]);
    assert_eq!(
        unnamed.failed(&returned("po_1"), AT),
        Err(COMPLETED_ALREADY)
    );
    let paid = read([sent(), completed()]);
    assert_eq!(paid.failed(&UNSENT, AT), Err(COMPLETED_ALREADY));
    let failed = read([sent(), failed()]);
    assert_eq!(failed.failed(&returned("po_1"), AT), Ok(None));
    assert_eq!(failed.failed(&returned("po_2"), AT), Ok(None));

    let (kind, payload) = read([]).failed(&UNSENT, AT).unwrap().unwrap();
    let said = ["failureReason", "providerStatus", "providerFailureCode"].map(|f| &payload[f]);
    let words = (json!("Payout was not sent."), json!("failed"), Value::Null);
    assert_eq!((kind, said), (FAILED, [&words.0, &words.1, &words.2]));
    // Nobody refused it, and the record does not say that anybody did.
    assert_eq!(payload.get("cause"), None);
}

#[test]
fn a_refusal_closes_only_a_payout_that_was_never_sent() {
    let expected = |cause: &str, message: Value| {
        let data = json!({
            "payoutId": "pay_1",
            "failureReason": "Payout account details need review.",
            "providerStatus": "failed",
            "providerFailureCode": null,
            "providerFailureMessage": message,
            "cause": cause,
            "requestedAmount": "25.00",
            "feeAmount": "0.50",
            "netAmount": "24.50",
            "failedAt": AT,
        });
        Ok(Some((FAILED, data)))
    };
    let null = || Value::Null;
    let transferred = || referenced(json!("tr_1"), null(), null());
    for (cause, text) in [
        (Cause::TransferRefused, "transfer-refused"),
        (Cause::PayoutRefused, "payout-refused"),
    ] {
        let refused = refusal(cause, " No bank account. ");
        let closed = expected(text, json!("No bank account."));
        for payout in [read([]), read([transferred()])] {
            assert_eq!(payout.failed(&refused, AT), closed);
        }
        let unsaid = read([]).failed(&refusal(cause, " "), AT);
        assert_eq!(unsaid, expected(text, null()));
        // Each of these says that Stripe made a payout.
        for payout in [
            read([sent()]),
            read([referenced(null(), json!("po_1"), null())]),
            read([sent(), completed()]),
            read([completed()]),
        ] {
            assert_eq!(payout.failed(&refused, AT), Err(CONTRADICTED));
        }
        assert_eq!(read([sent(), failed()]).failed(&refused, AT), Ok(None));
    }
}

#[test]
fn a_failed_payout_leaves_the_count_of_the_month_it_was_requested_in() {
    let stream = |at| month_stream("acc_1", at);
    assert_eq!(
        stream(ASKED).as_deref(),
        Ok("settlement.payout-month-acc_1-2026-12")
    );
    let first = "settlement.payout-month-acc_1-2027-01";
    assert_eq!(
        stream("2026-12-31T23:59:59.999-01:00").as_deref(),
        Ok(first)
    );
    assert_eq!(stream("never"), Err(UNREADABLE));
    let window = |at| month_window(at).unwrap();
    let day = |date: &str| format!("{date}T00:00:00.000Z");
    assert_eq!(window(ASKED), [day("2026-12-01"), day("2027-01-01")]);
    assert_eq!(
        window("2028-02-29T10:00:00.000Z"),
        [day("2028-02-01"), day("2028-03-01")]
    );

    let payout = read([]);
    let counted = |id: &str| fact(COUNTED, json!({ "accountId": "acc_1", "payoutId": id }));
    let baseline = |ids: Value| {
        fact(
            BASELINE,
            json!({ "accountId": "acc_1", "activePayoutIds": ids }),
        )
    };
    let release = |history: &[Fact], counted: &[&str]| {
        let counted = counted.iter().map(|id| id.to_string()).collect();
        Month::read(history).unwrap().release(&payout, counted, AT)
    };
    let released = json!({ "accountId": "acc_1", "payoutId": "pay_1", "failedAt": AT });
    let released = (RELEASED, released);
    let started = |ids: Value| {
        let data = json!({ "accountId": "acc_1", "activePayoutIds": ids, "recordedAt": AT });
        (BASELINE, data)
    };
    let known = [baseline(json!(["pay_0", "pay_1"]))];
    let only = std::slice::from_ref(&released);
    assert_eq!(release(&known, &[]), only);
    let later = [baseline(json!([])), counted("pay_1")];
    assert_eq!(release(&later, &[]), only);
    let gone = [
        baseline(json!(["pay_1"])),
        fact(RELEASED, released.1.clone()),
    ];
    assert_eq!(release(&gone, &[]), []);
    // A month nobody counted yet starts with what its payouts are.
    let expected = [started(json!(["pay_0", "pay_1"])), released.clone()];
    assert_eq!(release(&[], &["pay_0", "pay_0", "pay_1"]), expected);
    assert_eq!(release(&[], &["pay_0"]), [started(json!(["pay_0"]))]);
    // One more counts, once, and whether it is the only one is what its month says.
    let count = |history: &[Fact], counted: &[&str]| {
        let counted = counted.iter().map(|id| id.to_string()).collect();
        let month = Month::read(history).unwrap();
        month.count("acc_1", "pay_1", counted, AT)
    };
    let more = json!({ "accountId": "acc_1", "payoutId": "pay_1", "requestedAt": AT });
    let more = (COUNTED, more);
    assert_eq!(count(&gone, &["pay_0"]), (true, vec![more.clone()]));
    assert_eq!(count(&known[..], &[]), (false, vec![]));
    let begun = |ids| vec![started(ids), more.clone()];
    assert_eq!(count(&[], &[]), (true, begun(json!([]))));
    let expected = (false, begun(json!(["pay_0"])));
    assert_eq!(count(&[], &["pay_0", "pay_0"]), expected);
    // The first baseline stands.
    let twice = [baseline(json!([])), baseline(json!(["pay_1"]))];
    assert_eq!(release(&twice, &[]), []);
    for unreadable in [
        baseline(Value::Null),
        baseline(json!([1])),
        counted("x"),
        sent(),
    ] {
        let mut unreadable = unreadable;
        if unreadable.kind == COUNTED {
            unreadable.payload["payoutId"] = Value::Null;
        }
        assert_eq!(Month::read(&[unreadable]), Err(UNREADABLE));
    }
}

fn opened() -> Fact {
    let payload = json!({ "accountId": "acc_1", "currencyCode": "usd", "openedAt": ASKED });
    fact(wallet::OPENED, payload)
}

fn entry(id: &str, direction: &str, amount: &str, payout: Value) -> Fact {
    let payload = json!({
        "accountId": "acc_1",
        "ledgerEntryId": id,
        "kind": "payout",
        "direction": direction,
        "amount": amount,
        "currencyCode": "usd",
        "fundsStatus": "available",
        "orderId": null,
        "paymentId": null,
        "payoutId": payout,
        "description": null,
        "postedAt": ASKED,
    });
    fact(wallet::POSTED, payload)
}

/// A wallet that sold for 100.00 and then has these entries.
fn ledger<const N: usize>(then: [Fact; N]) -> Ledger {
    let sold = entry("led_sale", "credit", "100.00", Value::Null);
    let history: Vec<_> = [opened(), sold].into_iter().chain(then).collect();
    Ledger::read(&history, "pay_1").unwrap()
}

fn debits() -> [Fact; 2] {
    let own = || json!("pay_1");
    [
        entry("led_payout_pay_1", "debit", "24.50", own()),
        entry("led_payout_fee_pay_1", "debit", "0.50", own()),
    ]
}

#[test]
fn a_wallet_gets_each_debit_back_once() {
    let paying = ledger(debits());
    assert!(paying.held() && paying.awaits_credit());
    let refund = paying
        .refund(&read([]), "Payout was not sent.", AT)
        .unwrap();
    assert!(!refund.short);
    let credit = |id: &str, kind: &str, amount: &str| {
        let data = json!({
            "accountId": "acc_1",
            "ledgerEntryId": id,
            "kind": kind,
            "direction": "credit",
            "amount": amount,
            "currencyCode": "usd",
            "fundsStatus": "available",
            "orderId": null,
            "paymentId": null,
            "payoutId": "pay_1",
            "description": "Payout was not sent.",
            "postedAt": AT,
        });
        (wallet::POSTED, data)
    };
    let expected = [
        credit("led_payout_reversal_pay_1", "payout-reversal", "24.50"),
        credit("led_payout_fee_reversal_pay_1", "fee", "0.50"),
    ];
    assert_eq!(refund.events, expected);

    // Nothing twice, and nothing for a payout the wallet never paid for.
    let back = |id: &str, amount: &str| entry(id, "credit", amount, json!("pay_1"));
    let net_back = || back("led_payout_reversal_pay_1", "24.50");
    let [net, fee] = debits();
    let part = ledger([net, fee, net_back()]);
    assert!(part.held() && !part.awaits_credit());
    let rest = part.refund(&read([]), "Payout was not sent.", AT).unwrap();
    assert_eq!(
        (rest.events, rest.short),
        (vec![expected[1].clone()], false)
    );
    let [net, fee] = debits();
    let fee_back = back("led_payout_fee_reversal_pay_1", "0.50");
    let settled = ledger([net, fee, net_back(), fee_back]);
    let other = ledger([entry("led_payout_pay_2", "debit", "24.50", json!("pay_2"))]);
    for ledger in [settled, other, ledger([])] {
        assert!(!ledger.held() && !ledger.awaits_credit());
        let refund = ledger
            .refund(&read([]), "Payout was not sent.", AT)
            .unwrap();
        assert_eq!((refund.events, refund.short), (vec![], false));
    }

    // An old debit under another id is held, and no credit is known to answer it.
    let old = ledger([entry("led_01ABC", "debit", "24.50", json!("pay_1"))]);
    assert!(old.held() && !old.awaits_credit());
    let refund = old.refund(&read([]), "Payout was not sent.", AT).unwrap();
    assert_eq!((refund.events, refund.short), (vec![], true));

    let odd = [opened(), entry("led_1", "debit", "24.505", json!("pay_1"))];
    assert!(Ledger::read(&odd, "pay_1").is_err());
}

#[test]
fn a_credit_that_clears_a_debt_says_so() {
    let [net, _] = debits();
    let owed = entry("led_owed", "debit", "90.00", Value::Null);
    let entered = json!({ "accountId": "acc_1", "balanceAmount": "-14.50", "enteredAt": ASKED });
    let owing = ledger([net, owed, fact(wallet::ENTERED, entered)]);
    let refund = owing.refund(&read([]), "Account closed.", AT).unwrap();
    let kinds: Vec<_> = refund.events.iter().map(|(kind, _)| *kind).collect();
    assert_eq!(kinds, [wallet::POSTED, wallet::RECOVERED]);
    // Only an entry names the payout.
    assert!(
        !refund.events[1]
            .1
            .as_object()
            .unwrap()
            .contains_key("payoutId")
    );
}

#[test]
fn a_lost_dispute_that_a_credit_takes_back_is_not_the_payout_s() {
    let [net, _] = debits();
    let lot = json!({
        "accountId": "acc_1", "fundingId": "wfp_1", "requestedAmount": "5.00",
        "feeAmount": "0.50", "currencyCode": "usd", "capturedAt": ASKED,
    });
    let lost = json!({
        "accountId": "acc_1", "disputeId": "dp_1", "fundingId": "wfp_1",
        "disputeAmount": "8.00", "disputeFeeAmount": "15.00", "currencyCode": "usd",
        "recordedAt": ASKED,
    });
    let disputed = ledger([
        net,
        fact(wallet::prepaid::FUNDED, lot),
        fact(wallet::prepaid::DISPUTE_LOST, lost),
    ]);
    let refund = disputed.refund(&read([]), "Account closed.", AT).unwrap();
    let said = refund.events.iter().map(|(kind, data)| {
        let of = |field: &str| data[field].as_str().unwrap_or_default().to_owned();
        (*kind, of("amount"), of("payoutId"))
    });
    let said: Vec<_> = said.collect();
    let entry = |amount: &str, payout: &str| (wallet::POSTED, amount.into(), payout.into());
    let taken = (wallet::prepaid::CLAWED_BACK, String::new(), String::new());
    assert_eq!(
        said,
        [
            taken,
            entry("3.00", ""),
            entry("15.00", ""),
            entry("24.50", "pay_1")
        ]
    );
    assert!(!refund.short);
}

#[test]
fn a_wallet_is_credited_only_when_the_platform_has_the_money() {
    let none = Trail::default();
    let transfer_tried = Trail {
        transfer_tried: true,
        ..Trail::default()
    };
    let transferred = Trail {
        transfer: Some("tr_1".into()),
        ..transfer_tried.clone()
    };
    let payout_tried = Trail {
        payout_tried: true,
        ..transferred.clone()
    };
    let paid_out = Trail {
        payout: Some("po_1".into()),
        ..payout_tried.clone()
    };
    let returned = Trail {
        transfer_returned: true,
        ..paid_out.clone()
    };
    let causes = [
        None,
        Some(Cause::TransferRefused),
        Some(Cause::PayoutRefused),
        Some(Cause::PayoutFailed),
    ];
    let (nothing, unclear, back) = (Owed::Nothing, Owed::Unclear, Owed::Return("tr_1"));
    // Stripe says that it has no transfer.
    for (trail, owed) in [
        (&none, nothing),
        (&transfer_tried, nothing),
        (&transferred, back),
    ] {
        assert_eq!(trail.owes(None, true), owed, "{trail:?}");
    }
    for (trail, owed) in [
        // Nothing left the platform, unless Stripe speaks of a payout that nobody can trace.
        (&none, [nothing, nothing, unclear, unclear]),
        // Nobody knows what came of the transfer, unless Stripe says that it made none.
        (&transfer_tried, [unclear, nothing, unclear, unclear]),
        (&transferred, [back, back, back, back]),
        // The money may be at the bank, unless Stripe says that it is not.
        (&payout_tried, [unclear, unclear, back, back]),
        // It made the payout that it says it refused, so only its failure counts.
        (&paid_out, [unclear, unclear, unclear, back]),
        (&returned, [nothing, nothing, nothing, nothing]),
    ] {
        assert_eq!(
            causes.map(|cause| trail.owes(cause, false)),
            owed,
            "{trail:?}"
        );
    }
    assert!(!none.sent() && transfer_tried.sent() && transferred.sent());
    let named = Trail {
        transfer: Some("tr_1".into()),
        ..Trail::default()
    };
    assert!(named.sent() && named.out() && paid_out.out());
    assert!(!transfer_tried.out() && !returned.out());
}

/// A source file of the incumbent's, however it was checked out.
fn unix(source: &str) -> String {
    source.replace("\r\n", "\n")
}

#[test]
fn the_facts_and_words_are_the_incumbent_s() {
    let domain = unix(include_str!("../../../domain/domain.ts"));
    for kind in [BASELINE, COUNTED, RELEASED] {
        assert!(domain.contains(&format!("type: \"{kind}\"")), "{kind}");
    }
    let month = month_stream("acc_1", ASKED).unwrap();
    let month = month.replace("acc_1-2026-12", "${accountId}-${utcTimestamp.slice(0, 7)}");
    assert!(domain.contains(&format!("`{month}`")), "{month}");
    let primitives = unix(include_str!("../../payout-primitives.ts"));
    let reconciliation = unix(include_str!("../../payout-reconciliation.ts"));
    let common = include_str!("../../../../../support/runtime-support/common.ts");
    for (source, words) in [
        (&*domain, ANOTHER_PAYOUT.why),
        (&*domain, ANOTHER_COMPLETION.why),
        (&*domain, CONTRADICTED.why),
        (&*domain, COMPLETED_ALREADY.why),
        (&*primitives, MISSING.why),
        (&*reconciliation, NO_ACCOUNT.why),
        (&*reconciliation, UNSENT.reason.unwrap()),
        (common, NOT_USD.why),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
    let causes = [
        Cause::TransferRefused,
        Cause::PayoutRefused,
        Cause::PayoutFailed,
    ];
    let causes = causes.map(|cause| format!("\"{}\"", cause.text()));
    for cause in &causes {
        let given = format!("cause: {cause},");
        assert_eq!(reconciliation.matches(&given).count(), 1, "{given}");
    }
    let causes = format!("type PayoutFailureCause = {};", causes.join(" | "));
    assert!(domain.contains(&causes), "{causes}");
    let refused = refusal(Cause::PayoutRefused, "").reason.unwrap();
    let refused = format!("failureReason: \"{refused}\",\n");
    assert_eq!(reconciliation.matches(&refused).count(), 2);
    for entry in [
        "led_payout_",
        "led_payout_fee_",
        "led_payout_reversal_",
        "led_payout_fee_reversal_",
    ] {
        assert!(
            primitives.contains(&format!("`{entry}${{payoutId}}`")),
            "{entry}"
        );
    }
}

/// Where the incumbent decides what may be sent, closed or given back. A change there has to
/// be made here too.
#[test]
fn what_moves_money_is_decided_where_the_incumbent_decides_it() {
    let domain = unix(include_str!("../../../domain/domain.ts"));
    let primitives = unix(include_str!("../../payout-primitives.ts"));
    let reconciliation = unix(include_str!("../../payout-reconciliation.ts"));
    for (source, text) in [
        (
            &domain,
            "(command.cause !== \"transfer-refused\" && command.cause !== \"payout-refused\") ||
          (state.status === \"requested\" && state.providerPayoutReference === null),",
        ),
        (
            &domain,
            "state.status !== \"completed\" || (reported !== null && state.providerPayoutReference !== null),",
        ),
        (
            &domain,
            "reported !== null && state.providerPayoutReference === null",
        ),
        (
            &primitives,
            "const nothingSent =
        cause === \"transfer-refused\" || transferNotMade || (!transfer.attempted && cause === undefined);",
        ),
        (
            &primitives,
            "const payoutNeverCreated = cause === \"payout-refused\" && transfer.payoutReference === null;
    if (transfer.payoutAttempted && cause !== \"payout-failed\" && !payoutNeverCreated) {",
        ),
        (
            &primitives,
            "result.cause === \"transfer-refused\" || result.cause === \"payout-refused\" ? result.cause : undefined;
    const cause = params.cause ?? keptRefusal;",
        ),
        (
            &primitives,
            "payoutAttempted: payout.provider_payout_reference !== null || providerPayout !== null,
      payoutReference: payout.provider_payout_reference ?? providerPayout?.provider_object_reference ?? null,",
        ),
        (
            &reconciliation,
            "if (latest.status === \"failed\" || !latest.heldByWallet) {
        return closePayoutWithoutSending(payout, latest, context, attempt.attemptId);
      }
      return latest.status !== funds.status || latest[created] !== null ? { received: true, ignored: true } : null;",
        ),
        (
            &reconciliation,
            "if (!closed.waitsForPass && (await loadCommittedPayoutFunds(payout.payout_id, payout.account_id)).heldByWallet) {",
        ),
        (
            &reconciliation,
            "const PROVIDER_CLOCK_ALLOWANCE_MS = 24 * 60 * 60 * 1000;",
        ),
        (
            &reconciliation,
            "const RETRY_REVIEW_AFTER_MS = 60 * 60 * 1000;",
        ),
        (
            &reconciliation,
            "return Date.now() - Date.parse(payout.requested_at) > RETRY_REVIEW_AFTER_MS;",
        ),
        (
            &reconciliation,
            "if (!failure.waitsForPass && (await loadCommittedPayoutFunds(payout.payout_id, payout.account_id)).heldByWallet) {",
        ),
        (
            &reconciliation,
            "if (funds.status === \"failed\" && funds.heldByWallet && funds.failureCause !== \"transfer-refused\") {",
        ),
        (
            &reconciliation,
            "        transferOperation &&
        !(funds.providerTransferReference ?? transferOperation.provider_object_reference) &&
        providerOperationByKind(operations, \"platform-transfer-reversal\")?.status !== \"succeeded\"",
        ),
        (
            &reconciliation,
            "const UNANSWERED_TRANSFER_SETTLES_AFTER_MS = 15 * 60 * 1000;",
        ),
        (
            &reconciliation,
            "const sentFrom = payoutAccount ?? transferAccount;",
        ),
        (
            &reconciliation,
            "const account = transferAccount ?? payoutAccount ?? readiness.provider_reference;",
        ),
        (
            &reconciliation,
            "if (!isProviderRefusal(error) || !isPastRetryReview(payout)) {",
        ),
        // `same`.
        (
            &reconciliation,
            "    reported.providerPayoutReference === reference &&
    (reported.payoutId === null || reported.payoutId === payout.payout_id) &&
    reported.amount === payoutAmounts(payout).netAmount &&
    reported.currencyCode === payout.currency_code
",
        ),
        // `other_request`.
        (
            &reconciliation,
            "  const own = {
    payoutId: payout.payout_id,
    accountId: payout.account_id,
    amount: payoutAmounts(payout).netAmount,
    currencyCode: payout.currency_code,
  };
  return operations
    .filter(({ operation_kind: kind }) =>
      [\"platform-transfer-create\", \"connected-account-payout-create\"].includes(kind),
    )
    .some(({ request_json: request }) => {
      const recorded = (request ?? {}) as Readonly<Record<string, unknown>>;
      return Object.entries(own).some(
        ([field, value]) => typeof recorded[field] === \"string\" && recorded[field] !== value,
      );
    });
",
        ),
        // `contradiction`, and what a failure comes to then.
        (
            &reconciliation,
            "  if (transferAccount && payoutAccount && transferAccount !== payoutAccount) {
    return DIFFERENT_PROVIDER_ACCOUNTS;
  }
  return recordedRequestDiffers(operations, payout) ? RECORDED_REQUEST_DIFFERS : null;
}
",
        ),
        (
            &reconciliation,
            "    const recordsDiffer = payoutRecordsDiffer(operations, payout);
    if (recordsDiffer) {
      await requireReview(recordsDiffer);
    }
",
        ),
        (
            &reconciliation,
            "      if (recordsDiffer) {
        return { received: true, ignored: true };
      }
      const failedAmounts = payoutAmounts(payout);
",
        ),
        // `Named::elsewhere`.
        (
            &reconciliation,
            "      if (payoutAccount && account !== payoutAccount) {
        return requireReview(DIFFERENT_PROVIDER_ACCOUNTS);
      }
      if (recordedRequestDiffers(operations, payout)) {
        return requireReview(RECORDED_REQUEST_DIFFERS);
      }
",
        ),
        (
            &primitives,
            "} else if (awaitsCredit || credited || transfer.returned || params.transferNotMade) {",
        ),
        (
            &primitives,
            "const awaitsCredit = committedEntry(payoutDebitLedgerEntryId(payout.payout_id)) !== null && !credited;",
        ),
    ] {
        assert!(source.contains(text), "{text}");
    }
    let words: Vec<_> = reconciliation.split_whitespace().collect();
    let flat = words.join(" ");
    for (operation, call) in [
        ("transferOperation", "findPlatformTransferForPayout"),
        ("payoutOperation", "findConnectedAccountPayoutForPayout"),
    ] {
        let looked = format!(
            "= {operation} ? await earlierAttempt(() => deps.moneyMovementGateway.{call}({{"
        );
        assert!(flat.contains(&looked), "{looked}");
    }
}

#[cfg(feature = "native-postgres")]
mod native {
    use super::{read, unix};
    use crate::postgres::{
        ASKING, CATCHING_UP, Error, Fault, JobPass, KEPT_ACCOUNTS, PayoutReconciliation, Reason,
        RequestedPayouts, SENDING, STARTING, Settled, Tally, payout::*, requested,
    };
    use crate::{records::*, *};
    use chase_sets_projection_runner::postgres::lane::{DurableJobStatus, Jobs, Lane, Record};
    use chase_sets_settlement_wallet_funding_source_runner::postgres::CaughtUp;
    use serde_json::{Value, json};

    /// The statements are the incumbent's own but for the casts that carry a time or
    /// JSON as text, and the columns this job does not read.
    #[test]
    fn the_statements_are_the_incumbent_s() {
        let queries = unix(include_str!("../../../read-model/queries.ts"));
        for statement in [
            sql::PENDING,
            sql::SUCCEEDED,
            sql::FAILED,
            sql::KEY,
            sql::RUN,
        ] {
            let own = statement
                .replace("::text::jsonb", "::jsonb")
                .replace("::text::timestamptz", "");
            assert!(queries.contains(&own), "{own}");
        }
        let baseline = sql::BASELINE.replace("::text::", "::");
        assert!(queries.contains(&baseline), "{baseline}");
        let (_, operations) = sql::OPERATIONS.split_once("FROM").unwrap();
        assert!(queries.contains(operations), "{operations}");

        // Which payouts are checked, and in which order. The incumbent keeps parts of that
        // apart, and passes its times and the claim's as parameters.
        let flat = |text: &str| {
            let words: Vec<_> = text.split_whitespace().collect();
            words.join(" ").replace("( ", "(").replace(" )", ")")
        };
        let part = |name: &str| {
            let (_, part) = queries.split_once(&format!("const {name} = `")).unwrap();
            part.split_once('`').unwrap().0.to_owned()
        };
        let reviewed = {
            let (_, reviewed) = queries.split_once("(reason: string) => `").unwrap();
            reviewed.split_once('`').unwrap().0
        };
        let mut own = queries
            .replace("${unsettledFailedPayout}", &part("unsettledFailedPayout"))
            .replace(
                "${failedPayoutAPassCanSettle}",
                &part("failedPayoutAPassCanSettle"),
            );
        for (name, why) in [
            ("FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY", UNMATCHED.why),
            ("CLOSED_PAYOUT_TRANSFER_NOT_RETURNED", STILL_OUT.why),
        ] {
            let asked = reviewed.replace("${reason}", why);
            own = own.replace(&format!("${{payoutReviewedFor({name})}}"), &asked);
        }
        for name in [
            "payoutWalletHolding",
            "payoutTransferNotReturned",
            "lastReachedByAPass",
        ] {
            own = own.replace(&format!("${{{name}}}"), &part(name));
        }
        for (given, value) in [
            (
                "($3::text || ' milliseconds')::interval",
                "INTERVAL '2 minutes'",
            ),
            (
                "($6::text || ' milliseconds')::interval",
                "INTERVAL '10 days'",
            ),
            (
                "($7::text || ' milliseconds')::interval",
                "INTERVAL '1 day'",
            ),
        ] {
            own = own.replace(given, value);
        }
        for time in [
            "PAYOUT_RECONCILIATION_CLAIM_TTL_MS = 120_000;",
            "PAID_PAYOUT_RECHECK_FOR_MS = 10 * 24 * 60 * 60 * 1000;",
            "PAID_PAYOUT_RECHECK_EVERY_MS = 24 * 60 * 60 * 1000;",
            "const limit = Math.max(1, Math.min(params.limit ?? 100, 500));",
            "Math.ceil(limit / 2),",
        ] {
            assert!(queries.contains(time), "{time}");
        }
        let queries = flat(&own);
        let between = |text: &str, from: &str, to: &str| {
            let (_, part) = text.split_once(from).unwrap();
            part.split_once(to).unwrap().0.to_owned()
        };
        let (from, to) = (
            "FROM settlement_payout_pages WHERE ",
            " AND NOT EXISTS (SELECT 1 FROM settlement_work_claims held",
        );
        let due = between(&flat(sql::DUE), from, to);
        assert!(queries.contains(&format!("{from}{due}{to}")), "{due}");
        assert!(flat(sql::CLAIM).contains(&due));
        for order in [
            "PARTITION BY reserved ORDER BY reached_at ASC NULLS FIRST, updated_at ASC, payout_id ASC) AS place",
            "PARTITION BY unaccounted ORDER BY reached_at ASC NULLS FIRST, updated_at ASC, payout_id ASC)",
            "ORDER BY place ASC, reserved DESC",
            "ORDER BY reserved DESC, place ASC LIMIT $1",
            "status IN ('failed', 'requested') AS unaccounted",
        ] {
            assert!(queries.contains(order), "{order}");
            assert!(flat(sql::DUE).contains(order), "{order}");
        }
        // One whose money is not settled counts for as long as a person is asked about it.
        let failed = "(status = 'failed' AND (0 < ";
        let (_, unsettled) = flat(sql::UNDER_REVIEW)
            .split_once(failed)
            .map(|(before, after)| (before.to_owned(), after.to_owned()))
            .unwrap();
        assert!(queries.contains(&format!("{failed}{unsettled}")));

        // How one is claimed, and held while something is sent for it.
        for statement in [sql::HOLD, sql::RENEW, sql::RELEASE, sql::HELD] {
            assert!(queries.contains(&flat(statement)), "{statement}");
        }
        let claim = flat(sql::CLAIM);
        let insert = between(&claim, "INSERT INTO", " SELECT");
        assert!(
            queries.contains(&format!("INSERT INTO{insert}")),
            "{insert}"
        );
        // A turn is counted when a pass gets to the payout, as the renewal of a claim does.
        assert!(queries.contains(
            "attempts = attempts + 1, updated_at = now() WHERE work_kind = 'payout-reconciliation'"
        ));
        assert!(claim.contains(
            "attempts = settlement_work_claims.attempts + 1, updated_at = EXCLUDED.updated_at"
        ));
        assert!(queries.contains("SELECT 'payout-reconciliation', payout_id, $2,"));
        assert!(claim.contains("SELECT 'payout-reconciliation', payout_id, $2::text,"));

        // A review that was answered is asked again as the incumbent opens one.
        let reopened = "SET status = 'pending', provider_object_reference = NULL, completed_at = NULL, updated_at = ";
        assert!(queries.contains(&format!(
            "{reopened}$2 WHERE operation_key = $1 AND status = 'succeeded'"
        )));
        assert!(flat(sql::REVIEW).contains(&format!(
            "DO UPDATE {reopened}EXCLUDED.updated_at WHERE settlement_provider_operations.status = 'succeeded'"
        )));
        let (_, closed) = sql::SUCCEEDED.split_once("SET").unwrap();
        let (closed, _) = closed.split_once("WHERE").unwrap();
        assert!(sql::ANSWERED.contains(closed));
    }

    #[test]
    fn a_person_is_asked_in_the_incumbent_s_words_and_once_for_each_reason() {
        let primitives = unix(include_str!("../../payout-primitives.ts"));
        let reconciliation = unix(include_str!("../../payout-reconciliation.ts"));
        let queries = unix(include_str!("../../../read-model/queries.ts"));
        for (source, asked) in [
            (&primitives, PAID_AFTER_FAILURE),
            (&primitives, ANOTHER_PAID),
            (&primitives, REFUSED_AFTER_SENDING),
            (&primitives, ON_RECORD),
            (&queries, STILL_OUT),
            (&primitives, NOT_RETURNED),
            (&queries, UNMATCHED),
            (&primitives, NOT_SENT),
            (&reconciliation, TWO_ACCOUNTS),
            (&reconciliation, MISMATCH),
            (&reconciliation, OTHER_REQUEST),
            (&primitives, NOWHERE_TO_SEND),
            (&primitives, NOWHERE_TO_CHECK),
            (&primitives, NOWHERE_TO_LOOK),
            (&primitives, TRANSFER_UNKNOWN),
            (&primitives, TRANSFER_UNCLEAR),
            (&reconciliation, NO_ACCOUNT),
        ] {
            let words = format!("\"{}\"", asked.why);
            assert!(source.contains(&words), "{words}");
        }
        for words in [
            "requireReview(`${EARLIER_TRANSFER_NOT_CONFIRMED} ${earlierTransfer.reason}`)"
                .to_owned(),
            format!(
                "requireReview(`{} ${{earlierPayout.reason}}`)",
                PAYOUT_UNCLEAR.why
            ),
        ] {
            assert!(reconciliation.contains(&words), "{words}");
        }
        // What Stripe answers instead of telling how a payout stands.
        let places = [
            "on the account it was sent from",
            "on the seller's provider account, and the account it was sent from is not on record",
        ];
        for (asked, said) in SILENT.iter().zip([
            "The provider has no payout by this reference",
            "The provider refused to report on this payout",
        ]) {
            assert!(
                primitives.contains(&format!("`{said} ${{where}}.`")),
                "{said}"
            );
            for (asked, place) in asked.iter().zip(places) {
                assert!(primitives.contains(&format!("\"{place}\"")), "{place}");
                assert_eq!(asked.why, format!("{said} {place}."));
            }
        }
        for status in [400, 401, 403, 404, 422, 499] {
            assert!(refuses(status), "{status}");
        }
        for status in [302, 409, 429, 500, 503] {
            assert!(!refuses(status), "{status}");
        }
        let kind = "payout-review-required";
        assert!(primitives.contains(&format!("PAYOUT_REVIEW_OPERATION_KIND = \"{kind}\";")));
        assert!(sql::REVIEW.contains(&format!("'{kind}'")));
        let digest = "createHash(\"sha256\").update(reason, \"utf8\").digest(\"hex\").slice(0, 16)";
        let key = format!("`payout:${{payoutId}}:review:${{{digest}}}`");
        assert!(primitives.contains(&key), "{key}");
    }

    #[test]
    fn a_payout_that_is_settled_closes_the_reviews_that_answers() {
        let primitives = unix(include_str!("../../payout-primitives.ts"));
        let listed = |name: &str| {
            let (_, list) = primitives.split_once(&format!("const {name} = [")).unwrap();
            let (list, _) = list.split_once("\n];").unwrap();
            let list = list.lines().map(|line| line.trim().trim_end_matches(','));
            list.filter(|line| !line.is_empty())
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        let named = [
            ("PAYOUT_NOT_SENT_AFTER_REPEATED_ATTEMPTS", NOT_SENT),
            ("PAYOUT_REFUSED_AFTER_IT_WAS_SENT", REFUSED_AFTER_SENDING),
            ("providerSilentAboutPayout(\"missing\", true)", SILENT[0][0]),
            (
                "providerSilentAboutPayout(\"missing\", false)",
                SILENT[0][1],
            ),
            ("providerSilentAboutPayout(\"refused\", true)", SILENT[1][0]),
            (
                "providerSilentAboutPayout(\"refused\", false)",
                SILENT[1][1],
            ),
            ("PAYOUT_HAS_NO_ACCOUNT_TO_BE_SENT_TO", NOWHERE_TO_SEND),
            ("PAYOUT_HAS_NO_ACCOUNT_TO_BE_CHECKED_ON", NOWHERE_TO_CHECK),
            ("CLOSED_PAYOUT_HAS_A_TRANSFER_ON_RECORD", ON_RECORD),
            ("FAILED_PAYOUT_TRANSFER_NOT_RETURNED", NOT_RETURNED),
            ("FAILED_PAYOUT_HAS_NO_ACCOUNT_TO_CHECK", NOWHERE_TO_LOOK),
            (
                "FAILED_PAYOUT_TRANSFER_COULD_NOT_BE_ASKED_ABOUT",
                TRANSFER_UNKNOWN,
            ),
        ];
        let (completion, failure) = named.split_at(8);
        let names = |of: &[(&str, Refused)]| {
            of.iter()
                .map(|(name, _)| (*name).to_owned())
                .collect::<Vec<_>>()
        };
        let asked = |of: &[(&str, Refused)]| of.iter().map(|(_, asked)| *asked).collect::<Vec<_>>();
        assert_eq!(listed("REVIEWS_ANSWERED_BY_COMPLETION"), names(completion));
        assert_eq!(asked(completion), BY_COMPLETION);
        let mut own = vec!["...REVIEWS_ANSWERED_BY_COMPLETION".to_owned()];
        own.extend(names(failure));
        assert_eq!(listed("REVIEWS_ANSWERED_BY_FAILURE"), own);
        assert_eq!(asked(failure), BY_FAILURE);
        let unclear = "|| reason.startsWith(EARLIER_TRANSFER_NOT_CONFIRMED)";
        assert!(primitives.contains(unclear));
    }

    #[test]
    fn the_schedule_is_the_incumbent_s_and_leaves_time_to_record_the_last_call() {
        let schedule = PayoutReconciliation::SCHEDULE;
        assert!(schedule.valid());
        let worker = unix(include_str!(
            "../../../../../support/runtime-support/worker-jobs.ts"
        ));
        let registered = format!(
            "\"{}\",\n        input.payoutReconciliationIntervalMs,",
            schedule.name
        );
        assert!(worker.contains(&registered));
        // What is begun before either moment is one call, the two that pay out or bring a
        // transfer back, or the search for an earlier payout. Nothing is begun after them.
        assert!(STARTING < SENDING);
        let longest = chase_sets_stripe::payouts::PAYOUT_LOOKUP.max(chase_sets_stripe::LIMIT * 2);
        assert!(SENDING + longest < schedule.pass_timeout);
        assert!(SENDING + longest <= ASKING);
        assert!(ASKING + chase_sets_stripe::LIMIT < schedule.pass_timeout);
        // A claim and a hold outlast the pass that made them, and a hold also the last
        // request by as much as the incumbent keeps back
        // (`PROVIDER_REQUESTS_AFTER_RENEWAL_MS`).
        for lasting in [sql::CLAIM, sql::HOLD, sql::RENEW] {
            assert!(
                lasting.contains("now() + INTERVAL '2 minutes'"),
                "{lasting}"
            );
        }
        let primitives = unix(include_str!("../../payout-primitives.ts"));
        assert!(primitives.contains("PROVIDER_ATTEMPT_TTL_MS = 2 * 60 * 1000;"));
        assert!(primitives.contains("PROVIDER_REQUESTS_AFTER_RENEWAL_MS = 30 * 1000;"));
        assert!(schedule.pass_timeout.as_secs() + 30 < 120);
    }

    #[test]
    fn the_kept_facts_of_added_funds_come_first_as_the_incumbent_applies_them() {
        let worker = unix(include_str!(
            "../../../../../support/runtime-support/worker-jobs.ts"
        ));
        let accounts = format!("const KEPT_FUNDING_ACCOUNTS_PER_PASS = {KEPT_ACCOUNTS};\n");
        assert_eq!(worker.matches(&accounts).count(), 1);
        for text in [
            "    const result = await applyKeptWalletFundingFacts(\n      settlement.wallets,\n",
            "        limit: KEPT_FUNDING_ACCOUNTS_PER_PASS,\n        ...walletFundingRefundHoldOption(",
            "          await applyKeptFundingFactsOnSchedule(settlement, logger);\n          const result = await settlement.payouts.reconcilePayoutsNeedingAttention(",
        ] {
            assert_eq!(worker.matches(text).count(), 1, "{text}");
        }
        // Accounts that are settled quickly leave the payouts time to begin. One that waits
        // long for a lock can take it all.
        assert!(CATCHING_UP < STARTING);

        // An account counts as run or is named, like a payout, and not in the run's record.
        let mut tally = Tally::of(6);
        for (account, came) in [
            (Some("acc_1"), CaughtUp::Applied(true)),
            (Some("acc_2"), CaughtUp::Applied(false)),
            (Some("acc_3"), CaughtUp::Held),
            (Some("acc_4"), CaughtUp::Waits),
            (Some("acc_5"), CaughtUp::Unavailable),
            (None, CaughtUp::Unavailable),
        ] {
            tally.caught_up(account, &came).unwrap();
        }
        assert_eq!(tally.counts.checked(), (0, 0));
        let done = tally.done("0.00".into());
        let (due, ran, acted) = (6, 2, 1);
        assert_eq!(done.pass, JobPass::Ran { due, ran, acted });
        let named = done.failed.iter().map(|failed| {
            let code = failed.code.as_deref().unwrap();
            (&*failed.item, code)
        });
        let expected = [
            ("acc_3", "kept-funding-held"),
            ("acc_4", "kept-funding-waits"),
            ("acc_5", "kept-funding-unavailable"),
            ("kept-fundings", "kept-funding-unavailable"),
        ];
        assert_eq!(named.collect::<Vec<_>>(), expected);
    }

    /// The worker takes a reply that counts a payout twice for no reply at all
    /// (`parseJobReply`), after money may have moved. It logs the first names only.
    #[test]
    fn a_payout_is_counted_as_run_or_named_and_a_person_s_come_first() {
        let settled = |reconciled, asked: Option<&str>, answered: Option<&str>| {
            Ok(Settled {
                reconciled,
                asked: asked.map(str::to_owned),
                answered: answered.map(str::to_owned),
            })
        };
        let refused = Some("stripe-refused-400");
        let mut tally = Tally::of(8);
        // Someone else took the eighth.
        tally.counts.skipped += 1;
        for (payout, settled) in [
            ("pay_1", settled(true, None, None)),
            ("pay_2", Err(MISSING.into())),
            // It failed at the bank, and Stripe did not return its transfer. The second
            // time nobody is asked anew.
            ("pay_3", settled(true, None, refused)),
            (
                "pay_4",
                settled(true, Some("transfer-not-returned"), refused),
            ),
            ("pay_5", settled(false, None, None)),
            ("pay_6", settled(false, Some("transfer-on-record"), None)),
        ] {
            tally.count(payout, settled).unwrap();
        }
        assert_eq!(tally.counts.checked(), (7, 1));
        // The seventh was not reached.
        let done = tally.done("95.00".into());
        let (due, ran, acted) = (8, 2, 1);
        assert_eq!(done.pass, JobPass::Ran { due, ran, acted });
        let named = done.failed.iter().map(|failed| {
            let code = failed.code.as_deref().unwrap();
            (&*failed.item, code)
        });
        let expected = [
            ("pay_4", "transfer-not-returned"),
            ("pay_6", "transfer-on-record"),
            ("pay_2", MISSING.code),
            ("pay_3", "stripe-refused-400"),
        ];
        assert_eq!(named.collect::<Vec<_>>(), expected);
        assert_eq!(done.amounts, [("underReviewAmount", "95.00".to_owned())]);
    }

    #[test]
    fn a_requested_check_goes_by_the_incumbent_s_names_and_words() {
        let jobs = unix(include_str!("../../payout-reconciliation-jobs.ts"));
        let schedule = RequestedPayouts::SCHEDULE;
        assert!(schedule.valid() && schedule.is_lane());
        let worker = unix(include_str!(
            "../../../../../support/runtime-support/worker-jobs.ts"
        ));
        let workflow = "settlement.payout-reconciliation-jobs";
        assert_eq!(schedule.name, format!("job:{workflow}.lane-1"));
        assert!(worker.contains(&format!("workflowName: \"{workflow}\",")));
        let Jobs {
            jobs: table,
            events,
            kinds,
            units,
            ..
        } = RequestedPayouts::JOBS;
        let units = units.unwrap();
        assert_eq!(
            (kinds, units.kinds),
            (&[requested::KIND][..], &[requested::KIND][..])
        );
        for (name, value) in [
            ("jobsTable", table),
            ("eventsTable", events),
            ("workUnitsTable", units.table),
            ("jobKind", requested::KIND),
            ("unitKind", requested::KIND),
        ] {
            assert!(jobs.contains(&format!("{name}: \"{value}\"")), "{value}");
        }
        for limit in ["workflowMaxActiveClaims", "jobMaxActiveClaims"] {
            assert!(jobs.contains(&format!("{limit}: input.{limit} ?? 1,")));
        }
        assert_eq!((units.workflow_limit, units.job_limit), (1, 1));
        for words in [
            requested::NOBODY.why,
            requested::NEVER_SENT,
            requested::STARTED,
            requested::ONE_DONE,
            requested::ALL_DONE,
            requested::NO_WORDS,
            RequestedPayouts::FAILED,
        ] {
            assert!(jobs.contains(&format!("\"{words}\"")), "{words}");
        }
        assert!(jobs.contains("reconciliationRunId: `rec_${job.jobId}`,"));
        assert!(jobs.contains("Math.max(1, Math.min(params.limit ?? 100, 500))"));
        assert!(jobs.contains("Math.max(job.progress.total, units.length, outcomes.length)"));
        assert!(jobs.contains("completeJob = total > 0 && terminalUnits.length >= total;"));
        assert!(jobs.contains("ORDER BY created_at ASC, unit_id ASC`"));
        let queries = unix(include_str!("../../../read-model/queries.ts"));
        assert!(queries.contains("WHERE provider_payout_reference = $1`"));
        assert!(sql::BY_REFERENCE.ends_with("WHERE page.provider_payout_reference = $1"));
        // A job without a list gets what a pass would take of one seller's, with half of the
        // places kept as a pass keeps them.
        let one = sql::DUE_FOR
            .replacen(
                "SELECT payout_id, provider_payout_reference",
                "SELECT payout_id",
                1,
            )
            .replacen("\n           AND account_id = $3", "", 1);
        assert_eq!(one, sql::DUE);
        assert!(
            unix(include_str!("../../../read-model/queries.ts")).contains("Math.ceil(limit / 2),")
        );
    }

    #[test]
    fn a_requested_check_says_what_came_of_each_payout_as_the_incumbent_does() {
        let failed =
            requested::failure("pay_1", "Stripe could not be reached.", "provider:timeout");
        assert_eq!(
            failed,
            json!({
                "payoutId": "pay_1",
                "status": "failed",
                "message": "Stripe could not be reached.",
                "code": "provider:timeout",
            })
        );
        assert_eq!(
            requested::told(&failed),
            json!({
                "payoutId": "pay_1",
                "message": "Stripe could not be reached.",
                "code": "provider:timeout",
            })
        );
        // Of an older unit, or one without words.
        let older = json!({ "payoutId": "pay_2", "status": "failed", "message": null });
        let words = requested::NO_WORDS;
        assert_eq!(
            requested::told(&older),
            json!({ "payoutId": "pay_2", "message": words })
        );
        assert_eq!(
            requested::outcome("pay_3", "ignored", None),
            json!({ "payoutId": "pay_3", "status": "ignored", "message": null })
        );

        let job = Record {
            id: "job_1".into(),
            kind: requested::KIND.into(),
            status: DurableJobStatus::Running,
            payload: json!({}),
            progress: requested::progress("processing", 1, 3, requested::ONE_DONE),
            result: None,
            error_message: None,
            event_context: None,
            attempt: 1,
            created_at: String::new(),
            started_at: None,
            completed_at: None,
            updated_at: String::new(),
        };
        assert_eq!(
            RequestedPayouts.failed(&job, RequestedPayouts::FAILED),
            requested::progress("failed", 1, 3, RequestedPayouts::FAILED)
        );
    }

    /// Nor does it read a reply with a code or an amount that is not written like this.
    #[test]
    fn the_worker_can_read_each_code_and_the_amount() {
        let worker = include_str!(
            "../../../../../../../infrastructure/platform-runtime/projection-socket.ts"
        );
        for written in [
            r"|[a-z]{2,20}(?:-[a-z]{2,20}){1,3}(?:-\\d{3}(?:-[0-9A-Za-z]{1,64})?)?",
            r"(?: [a-z][A-Za-z]{0,25}Amount:-?\\d{1,12}\\.\\d{2}){0,4}",
        ] {
            assert!(worker.contains(written), "{written}");
        }
        let refused = [
            MISSING,
            NO_ACCOUNT,
            ANOTHER_PAYOUT,
            ANOTHER_COMPLETION,
            CONTRADICTED,
            COMPLETED_ALREADY,
            NOT_USD,
            UNREADABLE,
            WALLET,
            PAID_AFTER_FAILURE,
            ANOTHER_PAID,
            REFUSED_AFTER_SENDING,
            ON_RECORD,
            STILL_OUT,
            NOT_RETURNED,
            UNMATCHED,
            NOT_SENT,
            TRANSFER_UNCLEAR,
            PAYOUT_UNCLEAR,
            MISMATCH,
            TWO_ACCOUNTS,
            NOWHERE_TO_SEND,
            NOWHERE_TO_CHECK,
            NOWHERE_TO_LOOK,
            TRANSFER_UNKNOWN,
            SILENT[0][0],
            SILENT[1][0],
            OTHER_REQUEST,
            UNCREDITED,
            OTHER_TRANSFER,
        ];
        let stripe = [
            chase_sets_stripe::Error::Refused(404),
            chase_sets_stripe::Error::Unreachable,
            chase_sets_stripe::Error::Unreadable,
        ]
        .map(|error| Reason::from(chase_sets_stripe::Fault::from(error)));
        let own = [Error::State, Error::Database].map(|error| match Fault::from(error) {
            Fault::Failed(reason) => reason,
            Fault::Ends(_) => panic!("the pass goes on"),
        });
        let reasons = refused.into_iter().map(Reason::from);
        for Reason { code, .. } in reasons.chain(stripe).chain(own) {
            let status = |part: &str| part.len() == 3 && part.bytes().all(|b| b.is_ascii_digit());
            let word = |part: &str| {
                (2..=20).contains(&part.len()) && part.bytes().all(|b| b.is_ascii_lowercase())
            };
            let words = match code.rsplit_once('-') {
                Some((words, last)) if status(last) => words,
                _ => &code,
            };
            assert!(words.split('-').all(word), "{code}");
            assert!((2..=4).contains(&words.split('-').count()), "{code}");
        }
    }

    /// Stripe knows a request it has seen by its key, whichever runtime sends it.
    #[test]
    fn what_stripe_is_asked_goes_by_the_incumbent_s_names() {
        let reconciliation = unix(include_str!("../../payout-reconciliation.ts"));
        let primitives = unix(include_str!("../../payout-primitives.ts"));
        let transfer = || "tr_1".to_owned();
        for (kind, source) in [
            (Kind::Transfer, &reconciliation),
            (Kind::Payout(transfer()), &reconciliation),
            (Kind::Return(transfer()), &primitives),
        ] {
            let order = Order::new(kind, &read([]), "acct_1", &[]).unwrap();
            let (name, _) = order.kind.names();
            assert!(source.contains(&format!("\"{name}\"")), "{name}");
            for key in [&order.operation, &order.key] {
                let own = key.replace("pay_1", "${payout.payout_id}");
                assert!(source.contains(&format!("`{own}`")), "{own}");
            }
        }
        let adapter = include_str!("../../../../../../../infrastructure/stripe-connect/index.ts");
        assert!(adapter.contains(&format!("\"{}\"", OTHER_TRANSFER.why)));
        assert!(adapter.contains(&format!("providerName: \"{PROVIDER}\"")));
    }

    fn before(more: Value) -> Operation {
        asked(TRANSFER, more)
    }

    /// What was asked of Stripe before, and is not known to have been made.
    fn asked(kind: &str, more: Value) -> Operation {
        let mut request = json!({
            "payoutId": "pay_1",
            "accountId": "acc_1",
            "providerReference": "acct_1",
            "amount": "24.50",
            "currencyCode": "usd",
        });
        let more = more.as_object().unwrap().clone();
        request.as_object_mut().unwrap().extend(more);
        Operation {
            name: "payout:pay_1:first".into(),
            kind: kind.into(),
            key: "key_1".into(),
            request,
            status: "failed".into(),
            object: None,
            recent: false,
        }
    }

    #[test]
    fn what_was_asked_before_is_only_asked_again_unchanged() {
        let ask = |before: Operation| {
            let order = Order::new(Kind::Transfer, &read([]), "acct_1", &[before])?;
            Ok::<_, Refused>((order.operation, order.key))
        };
        let same = Ok(("payout:pay_1:first".to_owned(), "key_1".to_owned()));
        assert_eq!(ask(before(json!({}))), same);
        // An older record may say less of it.
        assert_eq!(ask(before(json!({ "currencyCode": null }))), same);
        // The seller may have set up another account since.
        assert_eq!(ask(before(json!({ "providerReference": "acct_2" }))), same);
        for (field, was) in [
            ("payoutId", "pay_2"),
            ("accountId", "acc_2"),
            ("amount", "25.00"),
            ("currencyCode", "cad"),
        ] {
            let changed = before(json!({ field: was }));
            assert_eq!(ask(changed), Err(OTHER_REQUEST), "{field}");
        }
    }

    #[test]
    fn a_payout_stays_with_the_accounts_it_was_begun_on() {
        let moved = || json!({ "providerReference": "acct_2" });
        let transfer = || "tr_1".to_owned();
        let ask = |kind, made: &[Operation]| {
            let order = Order::new(kind, &read([]), "acct_1", made)?;
            Ok::<_, Refused>((order.operation, order.key))
        };
        // Its own names, as it was not asked for before.
        let own = (
            "payout:pay_1:payout".to_owned(),
            "settlement:payout:pay_1:payout".to_owned(),
        );
        let sent = [asked(TRANSFER, json!({}))];
        assert_eq!(ask(Kind::Payout(transfer()), &sent), Ok(own));
        let unnamed = || json!({ "providerReference": " " });
        let (one, two) = (Some("acct_1"), Some("acct_2"));
        for (made, sent_from, differ) in [
            (vec![], None, false),
            (vec![asked(TRANSFER, unnamed())], None, false),
            (vec![asked(TRANSFER, moved())], two, false),
            (vec![asked(PAYOUT, moved())], two, false),
            (
                vec![asked(TRANSFER, moved()), asked(PAYOUT, unnamed())],
                two,
                false,
            ),
            (
                vec![asked(TRANSFER, moved()), asked(PAYOUT, moved())],
                two,
                false,
            ),
            (
                vec![asked(TRANSFER, moved()), asked(PAYOUT, json!({}))],
                one,
                true,
            ),
            (
                vec![asked(TRANSFER, json!({})), asked(PAYOUT, moved())],
                two,
                true,
            ),
        ] {
            let named = Named::by(&made);
            assert_eq!((named.sent_from(), named.differ()), (sent_from, differ));
        }
        // Two accounts are named before what was asked for them, which can differ too.
        let other = |kind| asked(kind, json!({ "amount": "25.00" }));
        let two = [asked(TRANSFER, moved()), other(PAYOUT)];
        for (made, why) in [
            (&two[..], Some(TWO_ACCOUNTS)),
            (&[other(TRANSFER)], Some(OTHER_REQUEST)),
            (&[other(PAYOUT)], Some(OTHER_REQUEST)),
            (&[other("platform-transfer-reversal")], None),
            (&[asked(TRANSFER, moved())], None),
            (&[], None),
        ] {
            assert_eq!(contradiction(&read([]), made), why);
        }
        // A transfer comes back from wherever it went, and a question is no request.
        let kept = json!({ "payoutId": null, "accountId": null, "amount": null });
        let question = asked("payout-review-required", kept.clone());
        let made = [asked(TRANSFER, moved()), question];
        assert!(ask(Kind::Return(transfer()), &made).is_ok());
        let another = asked("platform-transfer-reversal", json!({ "amount": "25.00" }));
        let returned = ask(Kind::Return(transfer()), &[another]);
        assert_eq!(returned, Err(OTHER_REQUEST));
    }

    #[test]
    fn the_record_says_what_was_tried_and_what_came_of_it() {
        let made = |kind: &str, status: &str, object: Option<&str>| Operation {
            status: status.into(),
            object: object.map(str::to_owned),
            ..asked(kind, json!({}))
        };
        let returned = |status| made("platform-transfer-reversal", status, Some("trr_1"));
        let one = || Some("tr_1".to_owned());
        assert_eq!(trail(&read([]), &[]), Trail::default());
        for (made, trail_) in [
            (
                vec![made(TRANSFER, "failed", None)],
                Trail {
                    transfer_tried: true,
                    ..Trail::default()
                },
            ),
            (
                vec![
                    made(TRANSFER, "succeeded", Some("tr_1")),
                    made(PAYOUT, "failed", None),
                    returned("failed"),
                ],
                Trail {
                    transfer: one(),
                    transfer_tried: true,
                    payout_tried: true,
                    ..Trail::default()
                },
            ),
            (
                vec![
                    made(TRANSFER, "succeeded", Some("tr_1")),
                    made(PAYOUT, "succeeded", Some("po_1")),
                    returned("succeeded"),
                    made("payout-review-required", "pending", None),
                ],
                Trail {
                    transfer: one(),
                    transfer_tried: true,
                    transfer_returned: true,
                    payout: Some("po_1".into()),
                    payout_tried: true,
                },
            ),
        ] {
            assert_eq!(trail(&read([]), &made), trail_);
        }
        // What the payout names itself comes first.
        let own = read([super::sent()]);
        let other = [
            made(TRANSFER, "succeeded", Some("tr_9")),
            made(PAYOUT, "succeeded", Some("po_9")),
        ];
        let own = trail(&own, &other);
        let own = (own.transfer.as_deref(), own.payout.as_deref());
        assert_eq!(own, (Some("tr_1"), Some("po_1")));
    }
}
