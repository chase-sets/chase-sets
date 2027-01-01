//! A hold of the whole price of a purchase that nothing else pays for: `PlaceSpendHold` of
//! `decideWallet` with `fullAmountOnly`.
use super::{
    Event, HOLD_PLACED, Rule, USD, Wallet, amount, prepaid, prepaid::Source, signed_cents,
    timestamp,
};
use crate::Stop;
use serde_json::{Value, json};

/// A hold as the purchase that placed it finds it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placed<'a> {
    pub id: &'a str,
    pub is_active: bool,
    /// Why it ended (`releaseReason`).
    pub ended: Option<&'a str>,
    /// Its `expiresAt`, when that is a text.
    pub expires: Option<&'a str>,
}

impl Wallet {
    /// The holds with this id or one made after it (`<id>_1`), the oldest first.
    pub fn placed(&self, id: &str) -> Vec<Placed<'_>> {
        let holds = self.holds.iter().filter_map(|hold| {
            let own = hold.id.as_str()?;
            let rest = own.strip_prefix(id)?;
            (rest.is_empty() || rest.starts_with('_')).then(|| Placed {
                id: own,
                is_active: hold.active,
                ended: hold.ended.as_deref(),
                expires: hold.expires.as_ref().and_then(Value::as_str),
            })
        });
        holds.collect()
    }

    /// `PlaceSpendHold` with `fullAmountOnly`, on an open wallet: all of it or nothing. Money
    /// added by card that does not wait is set aside first, and only the rest of available
    /// balance. Nothing either when a hold of this id was placed before, which has to be of the same amount.
    pub fn place_whole(
        &self,
        hold: &str,
        cents: i64,
        at: &str,
        expires: &str,
        rule: &Rule,
    ) -> Result<Vec<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        if self.currency.as_deref() != Some(USD) || cents < 0 {
            return Err(Stop::Poison);
        }
        if let Some(own) = self.holds.iter().find(|own| own.id == hold) {
            return if signed_cents(&own.amount) == Some(cents) {
                self.settled(Vec::new())
            } else {
                Err(Stop::Poison)
            };
        }
        if cents == 0 || cents > self.spendable_cents(rule) {
            return self.settled(Vec::new());
        }
        let source = Source {
            reserved: &[],
            is_held: false,
            fresh: cents,
            rule,
            available: None,
        };
        let portions = self.draw(cents, &source);
        let mut data = json!({
            "accountId": account,
            "holdId": hold,
            "paymentId": null,
            "amount": amount(cents)?,
            "currencyCode": USD,
            "placedAt": timestamp(Some(&json!(at)))?,
            "expiresAt": timestamp(Some(&json!(expires)))?,
        });
        if !portions.is_empty() {
            data["prepaidPortions"] = prepaid::written(&portions)?;
        }
        self.settled(vec![(HOLD_PLACED, data)])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wallet::prepaid::tests::{earned, free, funded, opened};

    const AT: &str = "2026-12-20T10:00:00.000Z";
    const LATER: &str = "2026-12-21T10:00:00.000Z";

    fn wallet(events: &[Event]) -> Wallet {
        let mut wallet = Wallet::default();
        wallet.record(&[opened()]).unwrap();
        wallet.record(events).unwrap();
        wallet
    }

    #[test]
    fn a_hold_is_of_all_of_it_or_of_nothing() {
        let mut wallet = wallet(&[earned("10.00")]);
        assert_eq!(
            wallet.place_whole("hold_1", 1_001, AT, LATER, &free()),
            Ok(vec![])
        );
        assert_eq!(
            wallet.place_whole("hold_1", 0, AT, LATER, &free()),
            Ok(vec![])
        );
        let placed = wallet
            .place_whole("hold_1", 600, AT, LATER, &free())
            .unwrap();
        let data = json!({
            "accountId": "acc_seller",
            "holdId": "hold_1",
            "paymentId": null,
            "amount": "6.00",
            "currencyCode": "usd",
            "placedAt": AT,
            "expiresAt": LATER,
        });
        assert_eq!(placed, [(HOLD_PLACED, data)]);
        wallet.record(&placed).unwrap();
        assert_eq!(wallet.spendable(&free()), "4.00");
        // What is held is not there for the next one.
        assert_eq!(
            wallet.place_whole("hold_2", 401, AT, LATER, &free()),
            Ok(vec![])
        );
        let next = wallet
            .place_whole("hold_2", 400, AT, LATER, &free())
            .unwrap();
        assert_eq!(next.len(), 1);
    }

    #[test]
    fn money_added_by_card_is_set_aside_first() {
        let mut wallet = wallet(&[funded("wfp_1", "30.00", 1), earned("20.00")]);
        let placed = wallet
            .place_whole("hold_1", 4_000, AT, LATER, &free())
            .unwrap();
        assert_eq!(
            placed[0].1["prepaidPortions"],
            json!([{ "fundingId": "wfp_1", "amount": "30.00" }])
        );
        wallet.record(&placed).unwrap();
        assert_eq!(wallet.spendable(&free()), "10.00");
        let next = wallet
            .place_whole("hold_2", 1_000, AT, LATER, &free())
            .unwrap();
        assert_eq!(next[0].1.get("prepaidPortions"), None);
    }

    #[test]
    fn a_hold_is_placed_once() {
        let mut wallet = wallet(&[earned("10.00")]);
        let placed = wallet
            .place_whole("hold_1", 600, AT, LATER, &free())
            .unwrap();
        wallet.record(&placed).unwrap();
        assert_eq!(
            wallet.place_whole("hold_1", 600, LATER, LATER, &free()),
            Ok(vec![])
        );
        let other = wallet.place_whole("hold_1", 599, LATER, LATER, &free());
        assert_eq!(other, Err(Stop::Poison));
        let ended = wallet.release("hold_1", "expired", Some(&json!(LATER)));
        wallet.record(&ended.unwrap()).unwrap();
        assert_eq!(
            wallet.place_whole("hold_1", 600, LATER, LATER, &free()),
            Ok(vec![])
        );
        for (hold, cents) in [("hold_1_1", 600), ("hold_10", 100)] {
            let more = wallet
                .place_whole(hold, cents, LATER, LATER, &free())
                .unwrap();
            wallet.record(&more).unwrap();
        }
        let told = wallet.placed("hold_1").into_iter();
        let told: Vec<_> = told
            .map(|hold| (hold.id, hold.is_active, hold.ended, hold.expires))
            .collect();
        assert_eq!(
            told,
            [
                ("hold_1", false, Some("expired"), Some(LATER)),
                ("hold_1_1", true, None, Some(LATER)),
            ]
        );
    }

    #[test]
    fn a_wallet_nobody_opened_holds_nothing() {
        let hold = Wallet::default().place_whole("hold_1", 1, AT, LATER, &free());
        assert_eq!(hold, Err(Stop::Poison));
    }
}
