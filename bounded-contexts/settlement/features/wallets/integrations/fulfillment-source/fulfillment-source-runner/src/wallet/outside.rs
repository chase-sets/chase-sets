//! Refunds to the card that Payments did not make: `planOutsidePrepaidRefunds` of `domain/domain.ts`. An operator has
//! them taken off the lot, and the refused refund that they kept on hold ends with it. One commit does both, or nothing.
use super::{
    Event, Wallet, js,
    prepaid::Status,
    refund::{Evidence, Refund, Refusal, Report, required, reservation_id},
};
use crate::Stop;
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fmt::Write};

#[cfg(test)]
mod tests;

/// One of the processor's refunds, with what it took in cents.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Taken {
    pub reference: String,
    pub cents: i64,
}

/// `SettleOutsidePrepaidRefundsCommand`, in US dollars.
#[derive(Clone, Copy, Debug)]
pub struct Settlement<'a> {
    /// The refund that the processor refused to make, and what holds its money.
    pub held: Refund<'a>,
    pub reservation: &'a str,
    /// How the processor shows that it did not happen.
    pub evidence: Evidence<'a>,
    pub refunds: &'a [Taken],
    /// The debits somebody posted by hand that stand for none of them.
    pub reviewed: &'a [String],
}

/// Why nothing is taken off the lot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refused {
    /// As the money of a refund is not set aside.
    Money(Refusal),
    NotHeld,
    /// A debit may stand for one of them.
    Review,
}

impl Refused {
    pub fn name(self) -> &'static str {
        match self {
            Self::Money(why) => why.name(),
            Self::NotHeld => "reservation-not-held",
            Self::Review => "adjustment-review-required",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Plan {
    /// An earlier commit ended the held refund with these, which can be others than the ones that are asked for now.
    Settled(Vec<Taken>),
    Apply(Vec<Event>),
    Refused(Refused),
}

/// A debit that an operator posted by hand.
#[derive(Clone, Debug, PartialEq)]
pub struct Debit {
    pub entry: String,
    pub amount: String,
    pub at: Value,
}

/// `outsidePrepaidRefundId`: the id one of them has in the lot. The account sees it, so it does not say what the
/// processor calls the refund.
pub fn refund_id(held: &str, reference: &str) -> String {
    let digest = Sha256::digest(js::stringify(&json!([held, reference])));
    let mut id = "outside_".to_owned();
    for byte in digest.iter().take(16) {
        let _ = write!(id, "{byte:02x}");
    }
    id
}

/// `Date.parse`. None is a time that is before and after nothing.
fn moment(at: &Value) -> Result<Option<i64>, Stop> {
    match at.as_str().map(time::parse) {
        Some(Parsed::Ms(ms)) => Ok(Some(ms)),
        None | Some(Parsed::NaN) => Ok(None),
        Some(Parsed::Unknown) => Err(Stop::Time),
    }
}

impl Wallet {
    /// `debitAdjustmentEntriesSince` the money of `funding` came.
    pub fn debits_since(&self, funding: &str) -> Result<Vec<Debit>, Stop> {
        let Some(lot) = self.added.lot(funding) else {
            return Ok(Vec::new());
        };
        let [_, _, captured] = &lot.charged;
        let Some(captured) = moment(captured)? else {
            return Ok(Vec::new());
        };
        let mut debits = Vec::new();
        for entry in &self.entries {
            let is_by_hand = entry.kind == "adjustment"
                && entry.direction == "debit"
                && entry.order.is_none()
                && entry.payment.is_none();
            if is_by_hand && moment(&entry.at)?.is_some_and(|at| at >= captured) {
                debits.push(Debit {
                    entry: entry.id.clone(),
                    amount: entry.amount.clone(),
                    at: entry.at.clone(),
                });
            }
        }
        Ok(debits)
    }

    /// What `asked` comes to in this wallet.
    pub fn plan_outside(&self, asked: &Settlement<'_>, at: Option<&Value>) -> Result<Plan, Stop> {
        let Refund {
            funding,
            refund: held,
            ..
        } = asked.held;
        let named = asked.refunds.iter().map(|taken| {
            let reference = required(&taken.reference)?;
            let is_money = taken.cents > 0;
            is_money.then_some(()).ok_or(Stop::Poison)?;
            Ok((reference, refund_id(held, reference), taken.cents))
        });
        let named: Vec<_> = named.collect::<Result<_, Stop>>()?;
        let ids: HashSet<_> = named.iter().map(|(_, id, _)| id).collect();
        if named.is_empty() || ids.len() != named.len() {
            return Err(Stop::Poison);
        }
        let own = self.reservation(asked.reservation);
        let Some(own) = own.filter(|own| own.is_of(&asked.held)) else {
            return Ok(Plan::Refused(Refused::Money(Refusal::IdentityConflict)));
        };
        let reservations = self.added.reservations.iter();
        let of_lot = reservations.filter(|other| other.funding == funding);
        let paid = of_lot.filter_map(|other| Some((other, other.reference.as_deref()?)));
        let paid: Vec<_> = paid.collect();
        let settled: Vec<_> = paid
            .iter()
            .filter(|(other, reference)| other.refund == refund_id(held, reference))
            .map(|(other, reference)| Taken {
                reference: (*reference).to_owned(),
                cents: other.cents,
            })
            .collect();
        if !settled.is_empty() {
            return Ok(Plan::Settled(settled));
        }
        if own.status != Status::Active {
            return Ok(Plan::Refused(Refused::NotHeld));
        }
        // The lot has paid for one of them already.
        let is_taken = |reference: &str| paid.iter().any(|(_, known)| *known == reference);
        if named.iter().any(|(reference, ..)| is_taken(reference)) {
            return Ok(Plan::Refused(Refused::Money(Refusal::IdentityConflict)));
        }
        if self.added.lot(funding).is_none() {
            return Ok(Plan::Refused(Refused::Money(Refusal::Unavailable)));
        }
        let debits = self.debits_since(funding)?;
        if debits.iter().any(|it| !asked.reviewed.contains(&it.entry)) {
            return Ok(Plan::Refused(Refused::Review));
        }

        // The reservation goes first: what it set aside is part of what they took.
        let account = self.account.as_deref().ok_or(Stop::Poison)?;
        let mut next = self.clone();
        let mut events = Vec::new();
        let mut apply = |wallet: &mut Self, event: Option<Event>| -> Result<(), Stop> {
            let event = event.ok_or(Stop::Poison)?;
            wallet.record(std::slice::from_ref(&event))?;
            events.push(event);
            Ok(())
        };
        let released = next.releasing(&asked.held, asked.reservation, &asked.evidence, at)?;
        apply(&mut next, released)?;
        for (reference, id, cents) in &named {
            let refund = Refund {
                funding,
                refund: id,
                cents: *cents,
            };
            if let Some(why) = next.refusal(&refund) {
                return Ok(Plan::Refused(Refused::Money(why)));
            }
            let reserved = next.reserving(&refund, at)?;
            apply(&mut next, reserved)?;
            let report = Report {
                refund,
                reservation: &reservation_id(funding, id),
                reference,
                fact: &format!("payments.wallet-funding-outside-refund:{funding}:{reference}"),
            };
            let committed = next.committing(account, &report, at)?;
            apply(&mut next, committed)?;
        }
        Ok(Plan::Apply(events))
    }

    /// `SettleOutsidePrepaidRefunds`: the events of its plan. Nothing where it settled before or is refused.
    pub fn settle_outside(
        &self,
        asked: &Settlement<'_>,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let events = match self.plan_outside(asked, at)? {
            Plan::Apply(events) => events,
            Plan::Settled(_) | Plan::Refused(_) => Vec::new(),
        };
        self.settled(events)
    }
}
