//! What `prepaid.test.ts` says about added funds and lost disputes, over the same
//! streams.
use super::*;
use crate::{
    tests::{fold, with},
    wallet::prepaid::tests::{Stream, at, clawed, lost, opened, placed, posted},
};

fn funding(id: &'static str, cents: i64) -> Funding<'static> {
    Funding {
        id,
        requested: cents,
        fee: 89,
        gross: cents + 89,
    }
}

fn credit(funding: Funding<'static>) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| wallet.credit_funding(&funding, Some(&at(4)))
}

fn dispute(cents: i64, fee: i64) -> Lost<'static> {
    Lost {
        id: "dp_1",
        funding: "wfp_1",
        cents,
        fee,
    }
}

fn lose(lost: Lost<'static>) -> impl Fn(&Wallet) -> Result<Vec<Event>, Stop> {
    move |wallet| wallet.lose_dispute(&lost, Some(&at(8)))
}

fn added(id: &str) -> Event {
    let data = json!({
        "accountId": "acc_seller", "fundingId": id,
        "ledgerEntryId": format!("led_wallet_funding_{id}"), "requestedAmount": "7.50",
        "feeAmount": "0.89", "grossAmount": "8.39", "currencyCode": "usd", "capturedAt": at(4),
    });
    (FUNDED, data)
}

#[test]
fn a_funding_is_credited_once_with_what_was_asked_for() {
    let first = Stream(vec![opened()])
        .decides(credit(funding("wfp_3", 750)), &[added("wfp_3")])
        .decides(credit(funding("wfp_3", 750)), &[]);
    // Its fee is not credited, and none of it is available balance.
    first.stands([0, 0, 0, 0], &[("wfp_3", 750, 0)]);
    let wallet = fold(&first.0).unwrap();
    assert!(wallet.has_funding("wfp_3") && !wallet.has_funding("wfp_1"));
    assert_eq!(credit(funding("wfp_3", 751))(&wallet), Err(Stop::Poison));
    // What it was credited with is compared, not what is left of it.
    let spent = json!({ "prepaidPortions": [{ "fundingId": "wfp_3", "amount": "7.50" }] });
    let empty = first.and([posted("led_spend", "debit", "7.50", 5, spent)]);
    empty.stands([0, 0, 0, 0], &[("wfp_3", 0, 750)]);
    empty.decides(credit(funding("wfp_3", 750)), &[]);
}

#[test]
fn a_funding_needs_an_open_wallet_and_an_amount() {
    let nobody = Wallet::default();
    assert_eq!(credit(funding("wfp_3", 750))(&nobody), Err(Stop::Poison));
    assert_eq!(lose(dispute(400, 0))(&nobody), Err(Stop::Poison));
    let wallet = fold(&[opened()]).unwrap();
    for (requested, fee, gross) in [(0, 0, 1), (1, 0, 0), (1, -1, 1)] {
        let funding = Funding {
            requested,
            fee,
            gross,
            ..funding("wfp_3", 1)
        };
        assert_eq!(credit(funding)(&wallet), Err(Stop::Poison));
    }
    let undated = wallet.credit_funding(&funding("wfp_3", 750), None);
    assert_eq!(undated, Err(Stop::Poison));
}

/// A lost dispute as this command writes it.
fn recorded(amount: &str, fee: &str) -> Event {
    lost(amount, fee)
}

#[test]
fn a_lost_dispute_is_recorded_once_and_taken_back() {
    let own = recorded("4.00", "0.00");
    let taken = clawed(&own, &[("wfp_1", "4.00")], "0.00", 8);
    let after = Stream::new()
        .decides(lose(dispute(400, 0)), &[own, taken])
        .decides(lose(dispute(400, 0)), &[]);
    after.stands([5000, 0, 5000, 0], &[("wfp_1", 600, 0), ("wfp_2", 2000, 0)]);
    let wallet = fold(&after.0).unwrap();
    for other in [
        dispute(401, 0),
        dispute(400, 1),
        Lost {
            funding: "wfp_2",
            ..dispute(400, 0)
        },
    ] {
        assert_eq!(lose(other)(&wallet), Err(Stop::Poison), "{other:?}");
    }
}

#[test]
fn a_lost_dispute_waits_for_what_is_set_aside_in_its_lot() {
    let held = [placed("hold_1", "2.00", &[("wfp_1", "2.00")])];
    let own = recorded("4.00", "0.00");
    let waiting = Stream::new()
        .and(held)
        .decides(lose(dispute(400, 0)), &[own]);
    waiting.decides(lose(dispute(400, 0)), &[]);
}

#[test]
fn a_dispute_of_a_funding_nobody_credited_is_only_recorded() {
    let own = recorded("4.00", "15.00");
    let elsewhere = with(own.1, json!({ "fundingId": "wfp_9" }));
    let lost = Lost {
        funding: "wfp_9",
        ..dispute(400, 1500)
    };
    Stream::new().decides(lose(lost), &[(DISPUTE_LOST, elsewhere)]);
}
