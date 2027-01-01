//! What `prepaid.test.ts` says about refunds to the card, over the same streams.
use super::*;
use crate::{
    tests::{fold, with},
    wallet::{
        OPENED,
        prepaid::tests::{Stream, at, clawed, free, funded, lost, opened, placed, posted, refund},
    },
};

const ACCOUNT: &str = "acc_seller";

fn of(funding: &'static str, cents: i64) -> Refund<'static> {
    Refund {
        funding,
        refund: "wfr_1",
        cents,
    }
}

fn report(cents: i64) -> Report<'static> {
    Report {
        refund: of("wfp_1", cents),
        reservation: "prr_wfp_1_wfr_1",
        reference: "re_1",
        fact: "fact_1",
    }
}

fn reserve(refund: Refund<'static>) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| wallet.reserve_refund(&refund, Some(&at(6)))
}

fn commit(report: Report<'static>) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| wallet.commit_refund(ACCOUNT, &report, Some(&at(7)))
}

fn credit(report: Report<'static>) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    let failure = Failure {
        reason: Some("lost_or_stolen_card"),
        transaction: Some("txn_1"),
    };
    move |wallet| wallet.credit_refund(ACCOUNT, &report, &failure, Some(&at(9)))
}

const FAILED: Evidence<'static> = Evidence::Ended {
    cancelled: false,
    evidence: "evt_1",
};

fn release(evidence: Evidence<'static>) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| {
        let refund = of("wfp_1", 600);
        wallet.release_refund(&refund, "prr_wfp_1_wfr_1", &evidence, Some(&at(7)))
    }
}

/// The reservation of 6.00 of the first lot, as the wallet records it.
fn reserved() -> Event {
    let data = json!({
        "accountId": ACCOUNT, "reservationId": "prr_wfp_1_wfr_1", "fundingId": "wfp_1",
        "refundId": "wfr_1", "amount": "6.00", "currencyCode": "usd", "reservedAt": at(6),
    });
    (REFUND_RESERVED, data)
}

fn committed() -> Event {
    let data = json!({
        "accountId": ACCOUNT, "reservationId": "prr_wfp_1_wfr_1", "fundingId": "wfp_1",
        "refundId": "wfr_1", "ledgerEntryId": "led_wallet_funding_refund_wfp_1_wfr_1",
        "amount": "6.00", "currencyCode": "usd", "factId": "fact_1", "committedAt": at(7),
        "processorRefundReference": "re_1",
    });
    (REFUND_COMMITTED, data)
}

fn credited() -> Event {
    let data = json!({
        "accountId": ACCOUNT, "reservationId": "prr_wfp_1_wfr_1", "fundingId": "wfp_1",
        "refundId": "wfr_1", "ledgerEntryId": "led_wallet_funding_refund_failure_wfp_1_wfr_1",
        "amount": "6.00", "currencyCode": "usd", "processorRefundReference": "re_1",
        "failureReason": "lost_or_stolen_card", "failureBalanceTransactionReference": "txn_1",
        "factId": "fact_1", "creditedAt": at(9),
    });
    (REFUND_FAILURE_CREDITED, data)
}

fn exception(reason: &str, amount: &str, minute: u8) -> Event {
    let data = json!({
        "accountId": ACCOUNT, "reservationId": "prr_wfp_1_wfr_1", "fundingId": "wfp_1",
        "refundId": "wfr_1", "amount": amount, "factId": "fact_1", "reason": reason,
        "recordedAt": at(minute),
    });
    (REFUND_EXCEPTION, data)
}

fn released(extra: Value) -> Event {
    let data = json!({
        "accountId": ACCOUNT, "reservationId": "prr_wfp_1_wfr_1", "fundingId": "wfp_1",
        "refundId": "wfr_1", "amount": "6.00", "releasedAt": at(7),
    });
    (REFUND_RELEASED, with(data, extra))
}

fn answer(stream: &Stream, refund: Refund<'_>) -> Result<Result<String, Refusal>, Stop> {
    fold(&stream.0).unwrap().refund_reserved(&refund)
}

fn withdrawn(amount: &str) -> Event {
    posted("led_out", "debit", amount, 4, json!({ "kind": "payout" }))
}

#[test]
fn a_refund_sets_its_money_aside_once() {
    let stream = Stream::new()
        .decides(reserve(of("wfp_1", 600)), &[reserved()])
        .decides(reserve(of("wfp_1", 600)), &[])
        // The same refund for another amount is another request.
        .decides(reserve(of("wfp_1", 500)), &[]);
    let id = "prr_wfp_1_wfr_1".to_owned();
    assert_eq!(answer(&stream, of("wfp_1", 600)), Ok(Ok(id.clone())));
    let conflict = Ok(Err(Refusal::IdentityConflict));
    assert_eq!(answer(&stream, of("wfp_1", 500)), conflict);
    assert_eq!(fold(&stream.0).unwrap().spendable(&free()), "74.00");
    // It is still the same refund once it is paid, and over once it is not.
    let paid = stream.and([committed()]);
    assert_eq!(answer(&paid, of("wfp_1", 600)), Ok(Ok(id)));
    let back = paid.and([credited()]);
    assert_eq!(answer(&back, of("wfp_1", 600)), conflict);
    back.decides(reserve(of("wfp_1", 600)), &[]);
    let over = Stream::new().and([reserved(), released(json!({}))]);
    assert_eq!(answer(&over, of("wfp_1", 600)), conflict);
}

#[test]
fn a_refund_takes_only_what_its_own_lot_has_left() {
    let both = [("wfp_1", "8.00"), ("wfp_2", "20.00")];
    let other = |cents| Refund {
        refund: "wfr_2",
        ..of("wfp_1", cents)
    };
    let short = Refusal::InsufficientUnspent;
    for (since, refund, refusal) in [
        (vec![], of("wfp_1", 1000), None),
        // Never from another lot, and never from what was earned.
        (vec![], of("wfp_1", 1001), Some(short)),
        (vec![], of("wfp_9", 100), Some(Refusal::Unavailable)),
        (
            vec![placed("hold_1", "28.00", &both)],
            of("wfp_1", 200),
            None,
        ),
        (
            vec![placed("hold_1", "28.00", &both)],
            of("wfp_1", 201),
            Some(short),
        ),
        (vec![reserved()], other(400), None),
        (vec![reserved()], other(401), Some(short)),
        // Money the account owes stays in the lots, whichever lot is asked.
        (vec![withdrawn("75.00")], of("wfp_1", 500), None),
        (vec![withdrawn("75.00")], of("wfp_1", 501), Some(short)),
        (vec![withdrawn("70.00")], of("wfp_1", 1000), None),
        (vec![withdrawn("81.00")], of("wfp_2", 1), Some(short)),
        // A lost dispute ends refunds from its lot, also once it is taken back.
        (
            vec![lost("4.00", "0.00")],
            of("wfp_1", 100),
            Some(Refusal::Unavailable),
        ),
        (
            vec![
                lost("4.00", "0.00"),
                clawed(&lost("4.00", "0.00"), &[("wfp_1", "4.00")], "0.00", 8),
            ],
            of("wfp_1", 100),
            Some(Refusal::Unavailable),
        ),
        (vec![lost("4.00", "0.00")], of("wfp_2", 2000), None),
    ] {
        let mut stream = Stream::new().and(since);
        let events = reserve(refund)(&fold(&stream.0).unwrap()).unwrap();
        stream.0.extend(events);
        let found = answer(&stream, refund).unwrap();
        assert_eq!(found.err(), refusal, "{refund:?} {:?}", stream.0);
    }
    // A wallet nobody opened has nothing to refund, and is not opened to say so.
    let nobody = Wallet::default();
    let asked = of("wfp_1", 100);
    assert_eq!(nobody.reserve_refund(&asked, Some(&at(6))), Ok(vec![]));
    let refused = Ok(Err(Refusal::Unavailable));
    assert_eq!(nobody.refund_reserved(&asked), refused);
}

#[test]
fn a_paid_refund_leaves_its_lot_once() {
    let paid = Stream::new()
        .and([reserved()])
        .decides(commit(report(600)), &[committed()])
        .decides(commit(report(600)), &[]);
    paid.stands([5000, 0, 5000, 0], &[("wfp_1", 400, 0), ("wfp_2", 2000, 0)]);
    let wallet = fold(&paid.0).unwrap();
    assert_eq!(wallet.refund_committed(&report(600)), Ok(Ok(())));
    // One that was then given back was paid all the same.
    let back = paid.and([credited()]).decides(commit(report(600)), &[]);
    let wallet = fold(&back.0).unwrap();
    assert_eq!(wallet.refund_committed(&report(600)), Ok(Ok(())));
}

#[test]
fn a_paid_refund_that_matches_nothing_is_recorded_once_and_takes_nothing() {
    let elsewhere = Report {
        refund: of("wfp_2", 600),
        ..report(600)
    };
    let mut other_funding = exception("reservation-mismatch", "6.00", 7);
    other_funding.1["fundingId"] = "wfp_2".into();
    for (since, report, recorded) in [
        (
            vec![],
            report(600),
            exception("reservation-missing", "6.00", 7),
        ),
        (
            vec![reserved()],
            report(700),
            exception("reservation-mismatch", "7.00", 7),
        ),
        (vec![reserved()], elsewhere, other_funding),
        (
            vec![reserved(), released(json!({}))],
            report(600),
            exception("reservation-released", "6.00", 7),
        ),
    ] {
        let reason = recorded.1["reason"].as_str().unwrap().to_owned();
        let stream = Stream::new()
            .and(since)
            .decides(commit(report), &[recorded])
            .decides(commit(report), &[]);
        stream.stands(
            [5000, 0, 5000, 0],
            &[("wfp_1", 1000, 0), ("wfp_2", 2000, 0)],
        );
        let answer = fold(&stream.0).unwrap().refund_committed(&report);
        assert_eq!(
            answer.map(|own| own.map_err(str::to_owned)),
            Ok(Err(reason))
        );
    }
    // It opens a wallet that is not there, so the report is kept.
    let first = json!({ "accountId": ACCOUNT, "currencyCode": "usd", "openedAt": at(7) });
    let kept = exception("reservation-missing", "6.00", 7);
    Stream(vec![]).decides(commit(report(600)), &[(OPENED, first), kept]);
}

#[test]
fn a_paid_refund_that_fails_is_given_back_once() {
    let paid = || Stream::new().and([reserved(), committed()]);
    let back = paid()
        .decides(credit(report(600)), &[credited()])
        .decides(credit(report(600)), &[]);
    back.stands(
        [5000, 0, 5000, 0],
        &[("wfp_1", 1000, 0), ("wfp_2", 2000, 0)],
    );
    let wallet = fold(&back.0).unwrap();
    assert_eq!(wallet.refund_credited(&report(600)), Ok(Ok(())));
    // Another refund of the processor's, or a commit that named none, is not this one.
    let other = Report {
        reference: "re_2",
        ..report(600)
    };
    let mismatch = "failure-reservation-mismatch";
    paid().decides(credit(other), &[exception(mismatch, "6.00", 9)]);
    let mut unnamed = committed();
    unnamed
        .1
        .as_object_mut()
        .unwrap()
        .remove("processorRefundReference");
    Stream::new()
        .and([reserved(), unnamed])
        .decides(credit(report(600)), &[exception(mismatch, "6.00", 9)]);
    // One that was never paid took nothing. Its commit can still arrive, and the
    // report then gives the money back.
    let early = "failure-reservation-not-committed";
    Stream::new()
        .and([reserved()])
        .decides(credit(report(600)), &[exception(early, "6.00", 9)])
        .decides(credit(report(600)), &[])
        .decides(commit(report(600)), &[committed()])
        .decides(credit(report(600)), &[credited()]);
    let missing = "failure-reservation-missing";
    let stream = Stream::new().decides(credit(report(600)), &[exception(missing, "6.00", 9)]);
    let answer = fold(&stream.0).unwrap().refund_credited(&report(600));
    assert_eq!(answer, Ok(Err(missing)));
}

#[test]
fn a_reservation_ends_on_the_processors_word_alone() {
    let rejected = Evidence::CreateRejected {
        request: "req_1",
        code: "charge_already_refunded",
        absence: "req_2",
    };
    let cancelled = Evidence::Ended {
        cancelled: true,
        evidence: "evt_1",
    };
    for (evidence, said) in [
        (
            FAILED,
            json!({ "processorStatus": "failed", "evidenceId": "evt_1" }),
        ),
        (
            cancelled,
            json!({ "processorStatus": "cancelled", "evidenceId": "evt_1" }),
        ),
        (
            rejected,
            json!({
                "evidence": "create-rejected", "providerRequestId": "req_1",
                "rejectionCode": "charge_already_refunded", "absenceEvidenceId": "req_2",
            }),
        ),
    ] {
        Stream::new()
            .and([reserved()])
            .decides(release(evidence), &[released(said)])
            .decides(release(evidence), &[])
            .stands(
                [5000, 0, 5000, 0],
                &[("wfp_1", 1000, 0), ("wfp_2", 2000, 0)],
            );
    }
    let refused = |since: Vec<Event>, evidence| {
        let stream = Stream::new().and(since);
        assert_eq!(
            release(evidence)(&fold(&stream.0).unwrap()),
            Err(Stop::Poison)
        );
    };
    // There is none, it is of another amount, or its money went to the card.
    refused(vec![], FAILED);
    refused(vec![refund(REFUND_RESERVED, "wfp_1", "5.00")], FAILED);
    refused(vec![reserved(), committed()], FAILED);
    refused(vec![reserved(), committed(), credited()], FAILED);
    let nameless = Evidence::Ended {
        cancelled: false,
        evidence: " ",
    };
    refused(vec![reserved()], nameless);
}

/// The lost dispute of a lot waits for the refund that set its money aside, and is
/// taken back by the command that ends it.
#[test]
fn a_lost_dispute_follows_the_refund_it_waited_for() {
    let whole = lost("10.00", "0.00");
    let waiting = || Stream::new().and([reserved(), whole.clone()]);
    let after = [("wfp_1", "4.00"), ("wfp_2", "6.00")];
    let paid = [committed(), clawed(&whole, &after, "0.00", 7)];
    waiting()
        .decides(reserve(of("wfp_1", 600)), &[])
        .decides(commit(report(600)), &paid)
        // What it took stays taken when the refund comes back.
        .decides(credit(report(600)), &[credited()])
        .stands([5000, 0, 5000, 0], &[("wfp_1", 600, 0), ("wfp_2", 1400, 0)]);
    let said = json!({ "processorStatus": "failed", "evidenceId": "evt_1" });
    let ended = [
        released(said),
        clawed(&whole, &[("wfp_1", "10.00")], "0.00", 7),
    ];
    waiting().decides(release(FAILED), &ended);
}

/// Amounts and identities the incumbent throws on.
#[test]
fn a_report_without_an_identity_moves_nothing() {
    let stream = Stream(vec![opened(), funded("wfp_1", "10.00", 1), reserved()]);
    let wallet = fold(&stream.0).unwrap();
    let nameless = Report {
        fact: " ",
        ..report(600)
    };
    let unreferenced = Report {
        reference: "",
        ..report(600)
    };
    for refused in [
        reserve(of("wfp_1", 0))(&wallet),
        commit(report(0))(&wallet),
        commit(nameless)(&wallet),
        credit(nameless)(&wallet),
        credit(unreferenced)(&wallet),
    ] {
        assert_eq!(refused, Err(Stop::Poison));
    }
    // A commit may name no refund of the processor's, and then keeps none.
    let mut unnamed = committed();
    unnamed
        .1
        .as_object_mut()
        .unwrap()
        .remove("processorRefundReference");
    assert_eq!(commit(unreferenced)(&wallet), Ok(vec![unnamed]));
}
