//! What a payout takes out of a wallet, all of it or nothing (`planPayoutDebits` of `api/runtime.ts`, with
//! `assertPayoutLeavesHeldEarnings` of the domain).
use super::{Event, POSTED, Posting, Prepaid, Wallet};
use crate::Stop;
use serde_json::Value;

/// One debit of a payout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Debit {
    /// The `ledgerEntryId`.
    pub entry: String,
    /// `payout` for what is sent, or `fee`.
    pub kind: &'static str,
    pub cents: i64,
    pub description: String,
}

/// Why a wallet does not pay for a payout.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unpaid {
    Unopened,
    /// It has paid for it. Somebody else may have asked for the same payout.
    Posted,
    /// Its available balance is less.
    Low,
    /// It has enough, and active holds reserve some of that.
    Reserved,
}

impl Unpaid {
    /// What the seller is told.
    pub fn told(self) -> &'static str {
        match self {
            Self::Unopened => "Wallet must be opened first.",
            Self::Posted => "Ledger entry has already been posted.",
            Self::Low => "Available balance is too low for this payout.",
            Self::Reserved => {
                "Wallet balance is reserved for an in-flight checkout and is not yet payable."
            }
        }
    }
}

impl Wallet {
    /// The events of a payout's debits, each decided on what the one before it left. They take only what no active
    /// hold reserves of available balance. Any other debit records something that has happened, and may take that.
    pub fn pay_out(
        &self,
        payout: &str,
        debits: &[Debit],
        at: &Value,
    ) -> Result<Result<Vec<Event>, Unpaid>, Stop> {
        let Some(account) = &self.account else {
            return Ok(Err(Unpaid::Unopened));
        };
        let (mut wallet, mut events) = (self.clone(), Vec::new());
        for debit in debits {
            if wallet.has(&debit.entry) {
                return Ok(Err(Unpaid::Posted));
            }
            if wallet.available < debit.cents {
                return Ok(Err(Unpaid::Low));
            }
            if wallet.available - wallet.held < debit.cents {
                return Ok(Err(Unpaid::Reserved));
            }
            let mut posted = wallet.post(&Posting {
                account: account.clone(),
                entry: debit.entry.clone(),
                kind: debit.kind,
                credit: false,
                cents: debit.cents,
                pending: false,
                order: None,
                payment: None,
                description: debit.description.clone(),
                overdraw: false,
                prepaid: Prepaid::Untouched,
                at: Some(at),
            })?;
            for (_, data) in posted.iter_mut().filter(|(kind, _)| *kind == POSTED) {
                data["payoutId"] = payout.into();
            }
            wallet.record(&posted)?;
            events.extend(posted);
        }
        Ok(Ok(events))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wallet::{HOLD_PLACED, HOLD_RELEASED, OPENED, prepaid::FUNDED};
    use serde_json::json;

    const AT: &str = "2027-01-02T03:04:05.006Z";

    fn posting(kind: &'static str, credit: bool, cents: i64) -> Posting<'static> {
        Posting {
            account: "acc_1".into(),
            entry: format!("led_{kind}"),
            kind,
            credit,
            cents,
            pending: false,
            order: None,
            payment: None,
            description: kind.into(),
            overdraw: false,
            prepaid: Prepaid::Untouched,
            at: None,
        }
    }

    /// 50.00 that the account earned.
    fn earned() -> Wallet {
        let mut wallet = Wallet::default();
        let opened = json!({ "accountId": "acc_1", "currencyCode": "usd", "openedAt": AT });
        wallet.record(&[(OPENED, opened)]).unwrap();
        let at = AT.into();
        let sale = Posting {
            at: Some(&at),
            ..posting("sale", true, 5_000)
        };
        let sale = wallet.post(&sale).unwrap();
        wallet.record(&sale).unwrap();
        wallet
    }

    /// The same with 20.00 of it held.
    fn held() -> Wallet {
        let mut wallet = earned();
        let placed = json!({
            "accountId": "acc_1", "holdId": "hold_1", "paymentId": "pmt_1", "amount": "20.00",
            "currencyCode": "usd", "placedAt": AT, "expiresAt": null,
        });
        wallet.record(&[(HOLD_PLACED, placed)]).unwrap();
        wallet
    }

    fn debit(kind: &'static str, cents: i64) -> Debit {
        Debit {
            entry: format!("led_{kind}_pyo_1"),
            kind,
            cents,
            description: format!(" The {kind} "),
        }
    }

    /// What is left of it after these debits.
    fn left(wallet: &Wallet, debits: &[Debit]) -> Result<i64, Unpaid> {
        let events = wallet.pay_out("pyo_1", debits, &AT.into()).unwrap()?;
        let mut wallet = wallet.clone();
        wallet.record(&events).unwrap();
        Ok(wallet.available())
    }

    #[test]
    fn a_payout_and_its_fee_take_only_what_no_hold_reserves() {
        for kind in ["payout", "fee"] {
            assert_eq!(left(&held(), &[debit(kind, 3_000)]), Ok(2_000));
            assert_eq!(left(&held(), &[debit(kind, 3_001)]), Err(Unpaid::Reserved));
            assert_eq!(left(&held(), &[debit(kind, 5_001)]), Err(Unpaid::Low));
            assert_eq!(left(&earned(), &[debit(kind, 5_000)]), Ok(0));
        }
        let both = |sent, fee| [debit("payout", sent), debit("fee", fee)];
        assert_eq!(left(&held(), &both(2_999, 1)), Ok(2_000));
        assert_eq!(left(&held(), &both(3_000, 1)), Err(Unpaid::Reserved));
        assert_eq!(left(&earned(), &both(5_000, 1)), Err(Unpaid::Low));
        let mut ended = held();
        let released = json!({
            "accountId": "acc_1", "holdId": "hold_1", "amount": "20.00", "reason": "expired",
            "releasedAt": AT,
        });
        ended.record(&[(HOLD_RELEASED, released)]).unwrap();
        assert_eq!(left(&ended, &both(4_999, 1)), Ok(0));
        let nobodys = Wallet::default();
        assert_eq!(left(&nobodys, &[debit("payout", 1)]), Err(Unpaid::Unopened));
    }

    #[test]
    fn a_hold_on_money_added_by_card_reserves_only_the_rest_of_its_amount() {
        let mut wallet = earned();
        let funded = json!({
            "accountId": "acc_1", "fundingId": "wfp_1", "ledgerEntryId": "led_wallet_funding_wfp_1",
            "requestedAmount": "15.00", "feeAmount": "0.50", "grossAmount": "15.50", "currencyCode": "usd",
            "capturedAt": AT,
        });
        let placed = json!({
            "accountId": "acc_1", "holdId": "hold_1", "paymentId": "pmt_1", "amount": "20.00",
            "currencyCode": "usd", "placedAt": AT, "expiresAt": null,
            "prepaidPortions": [{ "fundingId": "wfp_1", "amount": "15.00" }],
        });
        wallet
            .record(&[(FUNDED, funded), (HOLD_PLACED, placed)])
            .unwrap();
        assert_eq!(left(&wallet, &[debit("payout", 4_500)]), Ok(500));
        let more = [debit("payout", 4_501)];
        assert_eq!(left(&wallet, &more), Err(Unpaid::Reserved));
    }

    #[test]
    fn a_debit_for_what_has_happened_takes_what_a_hold_reserves() {
        let at = AT.into();
        for (kind, cents, overdraw) in [
            ("refund", 6_000, true),
            ("postage", 6_000, true),
            ("adjustment", 6_000, true),
            ("adjustment", 4_000, false),
            ("fee", 4_000, false),
        ] {
            let posting = Posting {
                overdraw,
                at: Some(&at),
                ..posting(kind, false, cents)
            };
            let mut wallet = held();
            let events = wallet.post(&posting).unwrap();
            wallet.record(&events).unwrap();
            assert_eq!(wallet.available(), 5_000 - cents, "{kind}");
        }
    }

    #[test]
    fn its_entries_name_the_payout_and_say_what_they_are() {
        let debits = [debit("payout", 972), debit("fee", 28)];
        let events = earned().pay_out("pyo_1", &debits, &AT.into());
        let told: Vec<_> = events.unwrap().unwrap();
        let [(sent, first), (fee, second)] = &*told else {
            panic!("{told:?}");
        };
        assert_eq!((*sent, *fee), (POSTED, POSTED));
        assert_eq!(
            *first,
            serde_json::json!({
                "accountId": "acc_1",
                "ledgerEntryId": "led_payout_pyo_1",
                "kind": "payout",
                "direction": "debit",
                "amount": "9.72",
                "currencyCode": "usd",
                "fundsStatus": "available",
                "orderId": null,
                "paymentId": null,
                "payoutId": "pyo_1",
                "description": "The payout",
                "postedAt": "2027-01-02T03:04:05.006Z",
            })
        );
        assert_eq!(second["payoutId"], "pyo_1");
        assert_eq!(second["amount"], "0.28");
        // Nothing is taken twice.
        let mut paid = earned();
        paid.record(&told).unwrap();
        assert_eq!(left(&paid, &debits), Err(Unpaid::Posted));
    }
}
