//! Refunds to the card of money added by card: the `ReservePrepaidRefund`,
//! `CommitPrepaidRefund`, `ReleasePrepaidRefund` and `CreditPrepaidRefundFailure`
//! branches of `decideWallet`, as `prepaid-refund-authority.ts` asks for them.
//!
//! Each command returns the events to append. The answer is read from the wallet
//! after those events, as the incumbent reads it from the committed state.
use super::{
    Event, USD, Wallet, amount, js,
    prepaid::{
        REFUND_COMMITTED, REFUND_EXCEPTION, REFUND_FAILURE_CREDITED, REFUND_RELEASED,
        REFUND_RESERVED, Reservation, Status,
    },
    timestamp,
};
use crate::Stop;
use serde_json::{Value, json};

#[cfg(test)]
mod tests;

/// One refund of one funding, in US dollars.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Refund<'a> {
    pub funding: &'a str,
    pub refund: &'a str,
    pub cents: i64,
}

/// A refund the processor reports, and the reservation it is of.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Report<'a> {
    pub refund: Refund<'a>,
    pub reservation: &'a str,
    /// The processor's refund.
    pub reference: &'a str,
    /// What reports it (`factId`).
    pub fact: &'a str,
}

/// Why a paid refund came back, in the processor's own words.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Failure<'a> {
    pub reason: Option<&'a str>,
    pub transaction: Option<&'a str>,
}

/// How the processor shows that a refund did not happen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Evidence<'a> {
    /// It refused to make the refund, and its whole list does not hold one.
    CreateRejected {
        request: &'a str,
        code: &'a str,
        absence: &'a str,
    },
    /// It made the refund and then failed it, or cancelled it.
    Ended { cancelled: bool, evidence: &'a str },
}

/// Why no money is set aside.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    InsufficientUnspent,
    Unavailable,
    IdentityConflict,
}

impl Refusal {
    pub fn name(self) -> &'static str {
        match self {
            Self::InsufficientUnspent => "insufficient-unspent",
            Self::Unavailable => "unavailable",
            Self::IdentityConflict => "identity-conflict",
        }
    }
}

/// `PrepaidRefundReservationDecision`.
enum Asked<'a> {
    Grant,
    Existing(&'a Reservation),
    Refused(Refusal),
}

/// What a report does to its reservation: it moves the money, it did already, or it
/// matches nothing and is only recorded.
enum Matched {
    Moves,
    Moved,
    Exception(&'static str),
}

/// `prepaidRefundReservationId`.
pub fn reservation_id(funding: &str, refund: &str) -> String {
    format!("prr_{funding}_{refund}")
}

impl Wallet {
    /// Sets the refund's money aside in its lot. No events when it is refused or
    /// set aside already.
    pub fn reserve_refund(
        &self,
        refund: &Refund<'_>,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        self.settled(self.reserving(refund, at)?.into_iter().collect())
    }

    /// `reserve_refund` without the lost disputes that a command takes back.
    pub(super) fn reserving(
        &self,
        refund: &Refund<'_>,
        at: Option<&Value>,
    ) -> Result<Option<Event>, Stop> {
        let cents = positive(refund.cents)?;
        let (Asked::Grant, Some(account)) = (self.asked(refund), &self.account) else {
            return Ok(None);
        };
        let data = json!({
            "accountId": account,
            "reservationId": reservation_id(refund.funding, refund.refund),
            "fundingId": refund.funding,
            "refundId": refund.refund,
            "amount": cents,
            "currencyCode": USD,
            "reservedAt": timestamp(at)?,
        });
        Ok(Some((REFUND_RESERVED, data)))
    }

    /// The answer to `reserve_refund`: the reservation that holds the money.
    pub fn refund_reserved(&self, refund: &Refund<'_>) -> Result<Result<String, Refusal>, Stop> {
        match self.asked(refund) {
            Asked::Existing(own) => Ok(Ok(own.id.clone())),
            Asked::Refused(why) => Ok(Err(why)),
            // The incumbent throws: the money is not set aside, and nothing refused it.
            Asked::Grant => Err(Stop::Poison),
        }
    }

    /// Takes the money of a refund the processor paid from its lot, once. A report
    /// that matches no open reservation is recorded and takes nothing.
    pub fn commit_refund(
        &self,
        account: &str,
        report: &Report<'_>,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        self.reported(account, at, |wallet| wallet.committing(account, report, at))
    }

    /// `commit_refund` on an open wallet, without the lost disputes that a command takes back.
    pub(super) fn committing(
        &self,
        account: &str,
        report: &Report<'_>,
        at: Option<&Value>,
    ) -> Result<Option<Event>, Stop> {
        let cents = positive(report.refund.cents)?;
        let fact = required(report.fact)?;
        let at = timestamp(at)?;
        match self.paid(report) {
            Matched::Moved => return Ok(None),
            Matched::Exception(why) => return self.exception(account, report, why, at),
            Matched::Moves => {}
        }
        let Refund {
            funding, refund, ..
        } = report.refund;
        let lot = self.added.lot(funding);
        if lot.is_none_or(|lot| lot.left < report.refund.cents) {
            return Err(Stop::Poison);
        }
        let mut data = json!({
            "accountId": account,
            "reservationId": report.reservation,
            "fundingId": funding,
            "refundId": refund,
            "ledgerEntryId": format!("led_wallet_funding_refund_{funding}_{refund}"),
            "amount": cents,
            "currencyCode": USD,
            "factId": fact,
            "committedAt": at,
        });
        let reference = js::trim(report.reference);
        if !reference.is_empty() {
            data["processorRefundReference"] = reference.into();
        }
        Ok(Some((REFUND_COMMITTED, data)))
    }

    /// The answer to `commit_refund`: an error names why nothing was taken.
    pub fn refund_committed(&self, report: &Report<'_>) -> Result<Result<(), &'static str>, Stop> {
        acknowledged(self.paid(report))
    }

    /// Puts the money of a paid refund that the processor then failed back in its
    /// lot, once. A report that matches no paid reservation is recorded and gives
    /// nothing back.
    pub fn credit_refund(
        &self,
        account: &str,
        report: &Report<'_>,
        failure: &Failure<'_>,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        self.reported(account, at, |wallet| {
            let cents = positive(report.refund.cents)?;
            let fact = required(report.fact)?;
            let reference = required(report.reference)?;
            let at = timestamp(at)?;
            match wallet.returned_by(report) {
                Matched::Moved => return Ok(None),
                Matched::Exception(why) => return wallet.exception(account, report, why, at),
                Matched::Moves => {}
            }
            let Refund {
                funding, refund, ..
            } = report.refund;
            let lot = wallet.added.lot(funding);
            if lot.is_none_or(|lot| lot.refunded < report.refund.cents) {
                return Err(Stop::Poison);
            }
            let said = |text: Option<&str>| {
                let text = text.map(js::trim).filter(|text| !text.is_empty());
                text.map_or(Value::Null, Value::from)
            };
            let data = json!({
                "accountId": account,
                "reservationId": report.reservation,
                "fundingId": funding,
                "refundId": refund,
                "ledgerEntryId": format!("led_wallet_funding_refund_failure_{funding}_{refund}"),
                "amount": cents,
                "currencyCode": USD,
                "processorRefundReference": reference,
                "failureReason": said(failure.reason),
                "failureBalanceTransactionReference": said(failure.transaction),
                "factId": fact,
                "creditedAt": at,
            });
            Ok(Some((REFUND_FAILURE_CREDITED, data)))
        })
    }

    /// The answer to `credit_refund`: an error names why nothing was given back.
    pub fn refund_credited(&self, report: &Report<'_>) -> Result<Result<(), &'static str>, Stop> {
        acknowledged(self.returned_by(report))
    }

    /// Ends the reservation of a refund that did not happen. Nothing when it ended
    /// so already, and a throw when the refund was paid.
    pub fn release_refund(
        &self,
        refund: &Refund<'_>,
        reservation: &str,
        evidence: &Evidence<'_>,
        at: Option<&Value>,
    ) -> Result<Vec<Event>, Stop> {
        let released = self.releasing(refund, reservation, evidence, at)?;
        self.settled(released.into_iter().collect())
    }

    /// `release_refund` without the lost disputes that a command takes back.
    pub(super) fn releasing(
        &self,
        refund: &Refund<'_>,
        reservation: &str,
        evidence: &Evidence<'_>,
        at: Option<&Value>,
    ) -> Result<Option<Event>, Stop> {
        let account = self.account.as_ref().ok_or(Stop::Poison)?;
        let shown = match *evidence {
            Evidence::CreateRejected {
                request,
                code,
                absence,
            } => json!({
                "evidence": "create-rejected",
                "providerRequestId": required(request)?,
                "rejectionCode": required(code)?,
                "absenceEvidenceId": required(absence)?,
            }),
            Evidence::Ended {
                cancelled,
                evidence,
            } => json!({
                "processorStatus": if cancelled { "cancelled" } else { "failed" },
                "evidenceId": required(evidence)?,
            }),
        };
        let cents = positive(refund.cents)?;
        let own = self.reservation(reservation);
        let own = own.filter(|own| own.is_of(refund)).ok_or(Stop::Poison)?;
        match own.status {
            Status::Committed | Status::Credited => return Err(Stop::Poison),
            Status::Released => return Ok(None),
            Status::Active => {}
        }
        let mut data = json!({
            "accountId": account,
            "reservationId": own.id,
            "fundingId": own.funding,
            "refundId": own.refund,
            "amount": cents,
            "releasedAt": timestamp(at)?,
        });
        if let (Value::Object(data), Value::Object(shown)) = (&mut data, shown) {
            data.extend(shown);
        }
        Ok(Some((REFUND_RELEASED, data)))
    }

    /// Why the refund's money cannot be set aside.
    pub(super) fn refusal(&self, refund: &Refund<'_>) -> Option<Refusal> {
        match self.asked(refund) {
            Asked::Refused(why) => Some(why),
            Asked::Grant | Asked::Existing(_) => None,
        }
    }

    /// `evaluatePrepaidRefundReservation`.
    fn asked(&self, refund: &Refund<'_>) -> Asked<'_> {
        let mut own = self.added.reservations.iter();
        let own = own.find(|own| own.funding == refund.funding && own.refund == refund.refund);
        if let Some(own) = own {
            let ended = matches!(own.status, Status::Released | Status::Credited);
            return if ended || own.cents != refund.cents {
                Asked::Refused(Refusal::IdentityConflict)
            } else {
                Asked::Existing(own)
            };
        }
        let (Some(USD), Some(lot), false) = (
            self.currency.as_deref(),
            self.added.lot(refund.funding),
            self.added.disputed(refund.funding),
        ) else {
            return Asked::Refused(Refusal::Unavailable);
        };
        if self.refundable().min(self.unreserved(lot)) < refund.cents {
            return Asked::Refused(Refusal::InsufficientUnspent);
        }
        Asked::Grant
    }

    pub(super) fn reservation(&self, id: &str) -> Option<&Reservation> {
        self.added.reservations.iter().find(|own| own.id == id)
    }

    /// `evaluatePrepaidRefundCommit`.
    fn paid(&self, report: &Report<'_>) -> Matched {
        let Some(own) = self.reservation(report.reservation) else {
            return Matched::Exception("reservation-missing");
        };
        if !own.is_of(&report.refund) || self.currency.as_deref() != Some(USD) {
            return Matched::Exception("reservation-mismatch");
        }
        match own.status {
            Status::Released => Matched::Exception("reservation-released"),
            Status::Committed | Status::Credited => Matched::Moved,
            Status::Active => Matched::Moves,
        }
    }

    /// `evaluatePrepaidRefundFailureCredit`.
    fn returned_by(&self, report: &Report<'_>) -> Matched {
        let Some(own) = self.reservation(report.reservation) else {
            return Matched::Exception("failure-reservation-missing");
        };
        let mismatch = Matched::Exception("failure-reservation-mismatch");
        if !own.is_of(&report.refund) || self.currency.as_deref() != Some(USD) {
            return mismatch;
        }
        let credited = match own.status {
            Status::Active | Status::Released => {
                return Matched::Exception("failure-reservation-not-committed");
            }
            Status::Committed => Matched::Moves,
            Status::Credited => Matched::Moved,
        };
        if own.reference.as_deref() != Some(js::trim(report.reference)) {
            return mismatch;
        }
        credited
    }

    /// Whether the wallet has what this report of a paid refund does, or its record of a
    /// report that matched nothing.
    pub fn shows_paid(&self, report: &Report<'_>) -> bool {
        self.shows(report, &self.paid(report))
    }

    /// The same of a paid refund that failed.
    pub fn shows_returned(&self, report: &Report<'_>) -> bool {
        self.shows(report, &self.returned_by(report))
    }

    fn shows(&self, report: &Report<'_>, matched: &Matched) -> bool {
        match matched {
            Matched::Moves => false,
            Matched::Moved => true,
            Matched::Exception(reason) => self.added.exceptions.iter().any(|own| {
                own.reservation == report.reservation
                    && own.fact == report.fact
                    && own.reason == *reason
            }),
        }
    }

    /// A report is never dropped: a wallet nobody opened is opened to keep it.
    fn reported(
        &self,
        account: &str,
        at: Option<&Value>,
        decide: impl Fn(&Self) -> Result<Option<Event>, Stop>,
    ) -> Result<Vec<Event>, Stop> {
        let (mut wallet, mut events) = (self.clone(), self.open(account, at)?);
        wallet.record(&events)?;
        let decided = decide(&wallet)?;
        events.extend(wallet.settled(decided.into_iter().collect())?);
        Ok(events)
    }

    /// The record of a report that matched nothing, once for each fact and reason.
    fn exception(
        &self,
        account: &str,
        report: &Report<'_>,
        reason: &str,
        at: &str,
    ) -> Result<Option<Event>, Stop> {
        let fact = js::trim(report.fact);
        let mut recorded = self.added.exceptions.iter();
        if recorded.any(|own| {
            own.reservation == report.reservation && own.fact == fact && own.reason == reason
        }) {
            return Ok(None);
        }
        let data = json!({
            "accountId": account,
            "reservationId": report.reservation,
            "fundingId": report.refund.funding,
            "refundId": report.refund.refund,
            "amount": amount(report.refund.cents)?,
            "factId": fact,
            "reason": reason,
            "recordedAt": at,
        });
        Ok(Some((REFUND_EXCEPTION, data)))
    }
}

impl Reservation {
    pub(super) fn is_of(&self, refund: &Refund<'_>) -> bool {
        self.funding == refund.funding && self.refund == refund.refund && self.cents == refund.cents
    }
}

fn acknowledged(matched: Matched) -> Result<Result<(), &'static str>, Stop> {
    match matched {
        Matched::Moved => Ok(Ok(())),
        Matched::Exception(why) => Ok(Err(why)),
        Matched::Moves => Err(Stop::Poison),
    }
}

/// `normalizeRequiredText`.
pub(super) fn required(text: &str) -> Result<&str, Stop> {
    let text = js::trim(text);
    if text.is_empty() {
        Err(Stop::Poison)
    } else {
        Ok(text)
    }
}

/// `normalizeMoneyAmount`, which refuses zero.
fn positive(cents: i64) -> Result<String, Stop> {
    if cents > 0 {
        amount(cents)
    } else {
        Err(Stop::Poison)
    }
}
