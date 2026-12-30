//! Money an account adds by card, as Payments reports it: the
//! `CreditPrepaidFunding` and `RecordPrepaidDisputeLost` branches of
//! `decideWallet`. Both are for a wallet that is open.
use super::{
    Event, USD, Wallet, amount,
    prepaid::{DISPUTE_LOST, FUNDED},
    timestamp,
};
use crate::Stop;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

/// A captured funding, in US dollars.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Funding<'a> {
    pub id: &'a str,
    /// What the account asked to add, which is what it is credited with.
    pub requested: i64,
    pub fee: i64,
    pub gross: i64,
}

/// A card dispute the account lost: what the processor took back, in US dollars.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lost<'a> {
    pub id: &'a str,
    pub funding: &'a str,
    pub cents: i64,
    pub fee: i64,
}

impl Wallet {
    /// Whether the funding is credited here.
    pub fn has_funding(&self, funding: &str) -> bool {
        self.added.lot(funding).is_some()
    }

    /// Whether it is credited here with these cents.
    pub fn shows_funding(&self, funding: &str, requested: i64) -> bool {
        let lot = self.added.lot(funding);
        lot.is_some_and(|lot| lot.requested == requested)
    }

    /// Whether this lost dispute is recorded, with these figures.
    pub fn shows_lost(&self, lost: &Lost<'_>) -> bool {
        let mut recorded = self.added.disputes.iter();
        let own = recorded.find(|own| own.id == lost.id);
        own.is_some_and(|own| {
            (own.funding.as_str(), own.cents, own.fee) == (lost.funding, lost.cents, lost.fee)
        })
    }

    /// Credits a funding as a lot of its own, once. A throw when it is credited
    /// already with another amount.
    pub fn credit_funding(
        &self,
        funding: &Funding<'_>,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let account = self.dollars()?;
        if funding.requested <= 0 || funding.gross <= 0 {
            return Err(Stop::Poison);
        }
        if let Some(lot) = self.added.lot(funding.id) {
            return if lot.requested == funding.requested {
                self.settled(Vec::new())
            } else {
                Err(Stop::Poison)
            };
        }
        let data = json!({
            "accountId": account,
            "fundingId": funding.id,
            "ledgerEntryId": format!("led_wallet_funding_{}", funding.id),
            "requestedAmount": amount(funding.requested)?,
            "feeAmount": amount(funding.fee)?,
            "grossAmount": amount(funding.gross)?,
            "currencyCode": USD,
            "capturedAt": timestamp(at)?,
        });
        self.settled(vec![(FUNDED, data)])
    }

    /// Records a lost dispute once, and takes it back as soon as nothing waits on
    /// its lot. A throw when it is recorded already with other figures.
    pub fn lose_dispute(&self, lost: &Lost<'_>, at: Option<&Value>) -> Result<Vec<Event>, Stop> {
        let account = self.dollars()?;
        if self.added.disputes.iter().any(|own| own.id == lost.id) {
            return if self.shows_lost(lost) {
                self.settled(Vec::new())
            } else {
                Err(Stop::Poison)
            };
        }
        let data = json!({
            "accountId": account,
            "disputeId": lost.id,
            "fundingId": lost.funding,
            "disputeAmount": amount(lost.cents)?,
            "disputeFeeAmount": amount(lost.fee)?,
            "currencyCode": USD,
            "recordedAt": timestamp(at)?,
        });
        self.settled(vec![(DISPUTE_LOST, data)])
    }

    /// The account of an open wallet in US dollars.
    fn dollars(&self) -> Result<&str, Stop> {
        match (self.account.as_deref(), self.currency.as_deref()) {
            (Some(account), Some(USD)) => Ok(account),
            _ => Err(Stop::Poison),
        }
    }
}
