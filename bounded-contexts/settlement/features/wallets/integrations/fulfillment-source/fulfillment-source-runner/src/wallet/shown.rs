//! What an account and an operator are told of money added by card, all of it from
//! the wallet's own stream (`loadPrepaidFundingLots` of `api/runtime.ts`).
use super::{
    Wallet, format_cents,
    prepaid::{Dispute, Lot, Reservation, Status},
    signed_cents,
};
use crate::Stop;
use serde_json::{Value, json};
use std::collections::BTreeMap;

impl Wallet {
    /// What refunds of all the lots could ask for together. What a lost dispute left in
    /// its lot can be spent and never refunded.
    pub fn refundable_total(&self) -> String {
        let lots = self.added.lots.iter();
        let undisputed = lots.filter(|lot| !self.added.disputed(&lot.funding));
        let unreserved: i64 = undisputed.map(|lot| self.unreserved(lot)).sum();
        format_cents(unreserved.min(self.refundable()))
    }

    /// `prepaidBalanceAmount`: what is left of the money added by card, in cents.
    pub fn added_left(&self) -> i64 {
        self.added.lots.iter().map(|lot| lot.left).sum()
    }

    /// Each funding it was credited with and what is left of it, in cents, one with nothing left included
    /// (`createPrepaidHoldingsReader`).
    pub fn added_lots(&self) -> impl Iterator<Item = (&str, i64)> {
        self.added.lots.iter().map(|lot| (&*lot.funding, lot.left))
    }

    /// `unfinished` of `api/account-wallet-reader.ts`: a payment, a refund to a card or a lost dispute has money
    /// set aside.
    pub fn is_unfinished(&self) -> bool {
        let mut refunds = self.added.reservations.iter();
        self.holds.iter().any(|hold| hold.active)
            || refunds.any(|own| own.status == Status::Active)
            || self.added.disputes.iter().any(|own| own.pending)
    }

    /// `payoutsNotReturned` of `api/account-wallet-reader.ts`: the payouts whose money left the wallet and was not
    /// all put back.
    pub fn payouts_out(&self) -> Result<Vec<&str>, Stop> {
        let mut taken = BTreeMap::<&str, i64>::new();
        for entry in self.entries.iter().filter(|entry| !entry.unpaid) {
            let payout = entry.payout.as_deref().ok_or(Stop::Data)?;
            let cents = signed_cents(&entry.amount).ok_or(Stop::Poison)?;
            let out = if entry.direction == "debit" {
                cents
            } else {
                -cents
            };
            *taken.entry(payout).or_default() += out;
        }
        let out = taken.into_iter().filter(|(_, cents)| *cents > 0);
        Ok(out.map(|(payout, _)| payout).collect())
    }

    /// `WalletPrepaidBalanceDetail` of this account, which nobody may have opened.
    pub fn prepaid(&self, account: &str) -> Value {
        let added = &self.added;
        let refundable = self.refundable();
        let lots = added.lots.iter().map(|lot| self.lot(lot, refundable));
        let reservations = added.reservations.iter().map(reservation);
        let exceptions = added.exceptions.iter().map(|own| &own.told);
        json!({
            "accountId": account,
            "currencyCode": self.currency,
            "prepaidBalanceAmount": format_cents(self.added_left()),
            "lots": lots.collect::<Vec<_>>(),
            "refundReservations": reservations.collect::<Vec<_>>(),
            "disputes": added.disputes.iter().map(dispute).collect::<Vec<_>>(),
            "refundExceptions": exceptions.collect::<Vec<_>>(),
        })
    }

    fn lot(&self, lot: &Lot, refundable: i64) -> Value {
        let funding = lot.funding.as_str();
        let unreserved = self.unreserved(lot);
        let unless = |stopped, cents| if stopped { 0 } else { cents };
        let [fee, gross, captured] = &lot.charged;
        json!({
            "fundingId": funding,
            "requestedAmount": format_cents(lot.requested),
            "feeAmount": fee,
            "grossAmount": gross,
            "spentAmount": format_cents(lot.spent),
            "refundedAmount": format_cents(lot.refunded),
            "clawedBackAmount": format_cents(lot.requested - lot.left - lot.spent - lot.refunded),
            "capturedAt": captured,
            "remainingAmount": format_cents(lot.left),
            "heldAmount": format_cents(self.held_of(funding)),
            "reservedForRefundAmount": format_cents(self.reserved_of(funding)),
            "spendableAmount": format_cents(unless(self.added.closed(funding), unreserved)),
            "refundableAmount": format_cents(
                unless(self.added.disputed(funding), unreserved.min(refundable))
            ),
        })
    }
}

fn reservation(own: &Reservation) -> Value {
    let status = match own.status {
        Status::Active => "active",
        Status::Committed => "committed",
        Status::Released => "released",
        Status::Credited => "credited",
    };
    let mut told = json!({
        "reservationId": own.id,
        "fundingId": own.funding,
        "refundId": own.refund,
        "amount": format_cents(own.cents),
        "status": status,
        "reservedAt": own.reserved,
        "settledAt": own.ended,
    });
    if let Some(reference) = &own.reference {
        told["processorRefundReference"] = reference.as_str().into();
    }
    told
}

fn dispute(own: &Dispute) -> Value {
    json!({
        "disputeId": own.id,
        "fundingId": own.funding,
        "disputeAmount": format_cents(own.cents),
        "disputeFeeAmount": format_cents(own.fee),
        "status": if own.pending { "pending" } else { "applied" },
        "recordedAt": own.recorded,
        "appliedAt": own.applied,
    })
}

#[cfg(test)]
mod tests {
    use super::super::{
        ENTERED, HOLD_RELEASED,
        funding::Lost,
        prepaid::{
            REFUND_COMMITTED, REFUND_EXCEPTION, REFUND_FAILURE_CREDITED, REFUND_RELEASED,
            REFUND_RESERVED,
            tests::{at, clawed, earned, funded, lost, opened, placed, posted, refund},
        },
        refund::{Refund, Report},
    };
    use super::*;
    use crate::tests::{fold, with};

    #[test]
    fn a_lot_tells_what_became_of_it() {
        let wallet = fold(&[
            opened(),
            funded("wfp_1", "10.00", 1),
            funded("wfp_2", "20.00", 1),
            refund(REFUND_RESERVED, "wfp_1", "6.00"),
            placed("hold_1", "3.00", &[("wfp_1", "2.00"), ("wfp_2", "1.00")]),
        ])
        .unwrap();
        let told = wallet.prepaid("acc_seller");
        assert_eq!(told["prepaidBalanceAmount"], "30.00");
        assert_eq!(
            told["lots"][0],
            json!({
                "fundingId": "wfp_1",
                "requestedAmount": "10.00",
                "feeAmount": "0.89",
                "grossAmount": null,
                "spentAmount": "0.00",
                "refundedAmount": "0.00",
                "clawedBackAmount": "0.00",
                "capturedAt": "2026-12-01T00:01:00.000Z",
                "remainingAmount": "10.00",
                "heldAmount": "2.00",
                "reservedForRefundAmount": "6.00",
                "spendableAmount": "2.00",
                "refundableAmount": "2.00",
            })
        );
        assert_eq!(
            told["refundReservations"],
            json!([{
                "reservationId": "prr_wfp_1_wfr_1",
                "fundingId": "wfp_1",
                "refundId": "wfr_1",
                "amount": "6.00",
                "status": "active",
                "reservedAt": "2026-12-01T00:06:00.000Z",
                "settledAt": null,
            }])
        );
        assert_eq!(wallet.refundable_total(), "21.00");
    }

    #[test]
    fn a_wallet_is_unfinished_while_money_is_set_aside() {
        let mut wallet = fold(&[opened(), funded("wfp_1", "10.00", 1)]).unwrap();
        assert_eq!(Wallet::default().added_left(), 0);
        assert!(!Wallet::default().is_unfinished());
        assert_eq!(wallet.added_left(), 1_000);
        let whole = lost("4.00", "0.00");
        let released = placed("hold_1", "3.00", &[]).1;
        for (event, is_unfinished) in [
            (placed("hold_1", "3.00", &[]), true),
            (
                (
                    HOLD_RELEASED,
                    with(released, json!({ "releasedAt": at(5) })),
                ),
                false,
            ),
            (refund(REFUND_RESERVED, "wfp_1", "6.00"), true),
            (refund(REFUND_RELEASED, "wfp_1", "6.00"), false),
            (whole.clone(), true),
            (clawed(&whole, &[("wfp_1", "4.00")], "0.00", 9), false),
        ] {
            wallet.record(std::slice::from_ref(&event)).unwrap();
            assert_eq!(wallet.is_unfinished(), is_unfinished, "{}", event.0);
        }
        assert_eq!(wallet.added_left(), 600);
    }

    #[test]
    fn a_payout_is_out_until_all_of_it_is_put_back() {
        let of = |entry, direction, amount, payout: Value| {
            posted(entry, direction, amount, 3, json!({ "payoutId": payout }))
        };
        let mut wallet = fold(&[
            opened(),
            earned("25.00"),
            posted("led_1", "debit", "1.00", 3, json!({})),
            of("led_2", "debit", "12.21", json!("pyo_1")),
            of("led_3", "debit", "0.29", json!("pyo_1")),
            of("led_4", "debit", "2.00", json!("pyo_2")),
        ])
        .unwrap();
        assert_eq!(wallet.payouts_out(), Ok(vec!["pyo_1", "pyo_2"]));
        for (entry, amount, out) in [
            ("led_5", "12.21", vec!["pyo_1", "pyo_2"]),
            ("led_6", "0.29", vec!["pyo_2"]),
        ] {
            let back = of(entry, "credit", amount, json!("pyo_1"));
            wallet.record(&[back]).unwrap();
            assert_eq!(wallet.payouts_out(), Ok(out));
        }
        let unnamed = of("led_7", "debit", "1.00", json!(7));
        wallet.record(&[unnamed]).unwrap();
        assert_eq!(wallet.payouts_out(), Err(Stop::Data));
    }

    #[test]
    fn a_lost_dispute_closes_its_lot_and_then_only_its_refunds() {
        let whole = lost("4.00", "0.00");
        let open = [
            opened(),
            funded("wfp_1", "10.00", 1),
            funded("wfp_2", "20.00", 1),
            whole.clone(),
        ];
        let mut wallet = fold(&open).unwrap();
        let amounts = |wallet: &Wallet| {
            let told = wallet.prepaid("acc_seller");
            let lot = &told["lots"][0];
            let [spendable, refundable, clawed] =
                ["spendableAmount", "refundableAmount", "clawedBackAmount"]
                    .map(|name| lot[name].as_str().unwrap().to_owned());
            let dispute = &told["disputes"][0];
            (spendable, refundable, clawed, dispute["status"].clone())
        };
        let told = |spendable: &str, clawed: &str, status: &str| {
            (
                spendable.into(),
                "0.00".into(),
                clawed.into(),
                json!(status),
            )
        };
        assert_eq!(amounts(&wallet), told("0.00", "0.00", "pending"));
        wallet
            .record(&[clawed(&whole, &[("wfp_1", "4.00")], "0.00", 9)])
            .unwrap();
        assert_eq!(amounts(&wallet), told("6.00", "4.00", "applied"));
        assert_eq!(wallet.refundable_total(), "20.00");
        let shows = |cents, fee| {
            wallet.shows_lost(&Lost {
                id: "dp_1",
                funding: "wfp_1",
                cents,
                fee,
            })
        };
        assert_eq!((shows(400, 0), shows(400, 1)), (true, false));
    }

    #[test]
    fn what_an_account_owes_is_refunded_to_no_card() {
        let wallet = fold(&[
            opened(),
            funded("wfp_1", "10.00", 1),
            posted("led_1", "debit", "7.00", 2, json!({})),
        ])
        .unwrap();
        let told = wallet.prepaid("acc_seller");
        assert_eq!(told["lots"][0]["spendableAmount"], "10.00");
        assert_eq!(told["lots"][0]["refundableAmount"], "3.00");
        assert_eq!(wallet.refundable_total(), "3.00");
        let none = Wallet::default().prepaid("acc_2");
        assert_eq!(none["accountId"], "acc_2");
        assert_eq!(none["currencyCode"], Value::Null);
        assert_eq!(none["prepaidBalanceAmount"], "0.00");
    }

    #[test]
    fn a_wallet_shows_what_it_was_told() {
        let mut wallet = fold(&[opened(), earned("5.00"), funded("wfp_1", "10.00", 1)]).unwrap();
        assert!(wallet.shows_funding("wfp_1", 1_000));
        assert!(!wallet.shows_funding("wfp_1", 999) && !wallet.shows_funding("wfp_2", 1_000));
        let report = |fact| Report {
            refund: Refund {
                funding: "wfp_1",
                refund: "wfr_1",
                cents: 600,
            },
            reservation: "prr_wfp_1_wfr_1",
            reference: "re_1",
            fact,
        };
        // Nothing was reserved, and only the report that is recorded is shown.
        assert!(!wallet.shows_paid(&report("fact_1")));
        wallet
            .record(&[refund(REFUND_EXCEPTION, "wfp_1", "6.00")])
            .unwrap();
        assert!(wallet.shows_paid(&report("fact_1")) && !wallet.shows_paid(&report("fact_2")));
        wallet
            .record(&[refund(REFUND_RESERVED, "wfp_1", "6.00")])
            .unwrap();
        assert!(!wallet.shows_paid(&report("fact_1")));
        let (kind, mut paid) = refund(REFUND_COMMITTED, "wfp_1", "6.00");
        paid["processorRefundReference"] = "re_1".into();
        wallet.record(&[(kind, paid)]).unwrap();
        assert!(wallet.shows_paid(&report("fact_2")));
        assert!(!wallet.shows_returned(&report("fact_2")));
        wallet
            .record(&[refund(REFUND_FAILURE_CREDITED, "wfp_1", "6.00")])
            .unwrap();
        assert!(wallet.shows_returned(&report("fact_2")));
        let told = wallet.prepaid("acc_seller");
        let reservation = &told["refundReservations"][0];
        assert_eq!(reservation["processorRefundReference"], "re_1");
        assert_eq!(reservation["settledAt"], "2026-12-01T00:09:00.000Z");
        let exception = &told["refundExceptions"][0];
        assert_eq!(exception["factId"], "fact_1");
        assert_eq!(exception["recordedAt"], "2026-12-01T00:07:00.000Z");
    }

    #[test]
    fn collections_open_once_for_who_has_owed_enough_for_long() {
        let entered = json!({ "enteredAt": "2026-12-01T00:00:00.000Z" });
        let mut wallet = fold(&[
            opened(),
            posted("led_1", "debit", "100.00", 0, json!({})),
            (ENTERED, entered),
        ])
        .unwrap();
        let (early, late) = ("2026-12-14T23:59:59.999Z", "2026-12-15T00:00:00.000Z");
        for (threshold, days, at) in [(10_000, 14, early), (10_001, 14, late), (10_000, 15, late)] {
            assert_eq!(wallet.collect(threshold, days, at), Ok(Vec::new()));
        }
        let opened = wallet.collect(10_000, 14, late).unwrap();
        assert_eq!(
            opened,
            [(
                super::super::COLLECTIONS,
                json!({
                    "accountId": "acc_seller",
                    "balanceAmount": "-100.00",
                    "negativeSince": "2026-12-01T00:00:00.000Z",
                    "thresholdAmount": "100.00",
                    "gracePeriodDays": 14,
                    "openedAt": late,
                })
            )]
        );
        wallet.record(&opened).unwrap();
        assert_eq!(wallet.collect(1, 0, late), Ok(Vec::new()));
        assert_eq!(Wallet::default().collect(1, 0, late), Err(Stop::Poison));
    }
}
