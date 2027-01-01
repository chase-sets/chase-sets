//! Payments' `payments.wallet-funding-reconciliation` as a leased scheduled job. It
//! finds out from Stripe what became of the wallet fundings, and of their refunds,
//! that nobody has settled, and has Settlement hold or give back a refund's money. See
//! the README for its rules.
use chase_sets_payments_wallet_funding_runner::{
    AUTHORIZED, CANCELLED, CAPTURED, CREATED, FAILED, REFUND_OPERATION_RECORDED,
    SUBMISSION_CLAIMED, evolve, initial_state, is_bank,
};
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use chase_sets_stripe::payments::{Outcome, Payment};
use serde_json::{Map, Value, json};

pub mod asked;
pub mod owed;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod refund;
pub mod reported;
pub mod returned;
pub mod reviewed;
#[cfg(test)]
mod tests;

/// `FUNDING_WAIT_MS`: how long a payment may wait to be paid before the job cancels it,
/// and how old a request for one must be before Stripe not having it means anything.
const PATIENCE_MS: i64 = 24 * 60 * 60 * 1000;

/// The funding's stored facts, or a command on them, are what the incumbent refuses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Refused;

/// An event a command decided: its type and payload.
pub type Event = (&'static str, Value);

type Object = Map<String, Value>;

/// What was learned of a funding's payment.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seen {
    Authorized,
    Captured,
    Failed,
    Cancelled,
    /// Cancelled by this job, because nobody paid it in time.
    Expired,
}

/// Stripe's payment for a funding, as far as it matters here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Answer<'a> {
    pub reference: &'a str,
    /// None while nothing is certain.
    pub seen: Option<Seen>,
    /// In minor units.
    pub amount: Option<i64>,
    pub currency: Option<&'a str>,
    /// Whether any of its money went back to the payer.
    pub returned: bool,
    /// Whether a bank is taking the money now.
    pub is_processing: bool,
    /// Stripe's word for why its last attempt failed.
    pub failure: Option<&'a str>,
}

impl<'a> Answer<'a> {
    /// Stripe's answer for a payment, of which it is certain that `seen` happened to it.
    pub fn of(payment: &'a Payment, seen: Option<Seen>) -> Self {
        Self {
            reference: &payment.reference,
            seen,
            amount: payment.amount,
            currency: payment.currency.as_deref(),
            returned: payment.returned.is_some(),
            is_processing: payment.status == PROCESSING,
            failure: payment.failure_code.as_deref(),
        }
    }
}

/// Stripe's word for a payment that a bank is taking the money for.
const PROCESSING: &str = "processing";

/// `bankFailure`: why a bank refused a debit, in the only words an account is told.
fn refused_because(code: Option<&str>) -> &'static str {
    match code {
        Some("insufficient_funds") => "insufficient-funds",
        Some("account_closed" | "bank_account_unusable" | "no_account") => "account-unavailable",
        _ => "debit-refused",
    }
}

/// What an answer says for certain. One still under way, or that this does not know,
/// says nothing.
pub fn seen(outcome: Outcome) -> Option<Seen> {
    match outcome {
        Outcome::Authorized => Some(Seen::Authorized),
        Outcome::Captured => Some(Seen::Captured),
        Outcome::Failed => Some(Seen::Failed),
        Outcome::Cancelled => Some(Seen::Cancelled),
        Outcome::Pending | Outcome::Unknown => None,
    }
}

/// A wallet funding as its facts leave it (`WalletFundingState`), those decided since
/// included.
#[derive(Debug, Clone, PartialEq)]
pub struct Funding {
    state: Object,
    /// Its refunds in the order they were first recorded, which is the incumbent's
    /// `Object.values(state.refunds)`.
    refunds: Vec<String>,
    /// When somebody first set out to create its payment.
    claimed_at: Option<String>,
    /// What the commands decided and nobody has recorded yet.
    pub decided: Vec<Event>,
    /// Whether nothing can come of it any more, so that its amount need not count
    /// against its account's limit.
    pub freed: bool,
    /// Whether something may come of it after all, so that its amount counts again.
    pub restored: bool,
}

impl Funding {
    pub fn read(history: &[Fact]) -> Result<Self, Refused> {
        Self::of(history.iter().map(|fact| (&*fact.kind, &fact.payload)))
    }

    /// The same from the type and the payload of each of its facts.
    pub fn of<'a>(
        history: impl IntoIterator<Item = (&'a str, &'a Value)>,
    ) -> Result<Self, Refused> {
        let mut funding = Self {
            state: initial_state(),
            refunds: Vec::new(),
            claimed_at: None,
            decided: Vec::new(),
            freed: false,
            restored: false,
        };
        for (kind, payload) in history {
            funding.apply(kind, payload.as_object().ok_or(Refused)?)?;
        }
        Ok(funding)
    }

    fn apply(&mut self, kind: &str, data: &Object) -> Result<(), Refused> {
        if kind == REFUND_OPERATION_RECORDED {
            let id = text(data, "refundId").ok_or(Refused)?;
            if !self.refunds.iter().any(|known| known == id) {
                self.refunds.push(id.to_owned());
            }
        }
        if kind == SUBMISSION_CLAIMED && !self.claimed() {
            self.claimed_at = text(data, "at").map(str::to_owned);
        }
        let state = std::mem::take(&mut self.state);
        self.state = evolve(state, kind, data).map_err(|_| Refused)?;
        Ok(())
    }

    fn decide(&mut self, kind: &'static str, data: Object) -> Result<(), Refused> {
        self.apply(kind, &data)?;
        self.decided.push((kind, Value::Object(data)));
        Ok(())
    }

    fn quote(&self) -> Option<&Object> {
        self.state.get("quote")?.as_object()
    }

    fn quoted(&self, field: &str) -> Option<&str> {
        text(self.quote()?, field)
    }

    pub fn captured(&self) -> bool {
        text(&self.state, "capturedAt").is_some()
    }

    /// What Stripe calls its payment, once that is known.
    pub fn reference(&self) -> Option<&str> {
        text(&self.state, "processorPaymentReference")
    }

    pub fn refunds(&self) -> &[String] {
        &self.refunds
    }

    fn status(&self) -> Option<&str> {
        text(&self.state, "status")
    }

    /// Whether its money comes from a bank account.
    pub fn is_bank(&self) -> bool {
        is_bank(&self.state)
    }

    /// Whether `payment`, as Stripe has it, is to be cancelled: one that can still be paid and is too `late` for that,
    /// or a debit that failed, which could still be tried again. A debit the bank is working on never is.
    pub fn is_to_cancel(&self, payment: &Payment, late: bool) -> bool {
        let is_bank = self.is_bank();
        match payment.outcome {
            Outcome::Pending => late && !(is_bank && payment.status == PROCESSING),
            Outcome::Failed => late || is_bank,
            _ => false,
        }
    }

    /// Whether somebody set out to create its payment.
    fn claimed(&self) -> bool {
        self.state.get("submissionClaimed") == Some(&Value::Bool(true))
    }

    /// `walletFundingClosed`: it is over without a charge. One that failed on a payment
    /// can still be paid on it.
    pub fn closed(&self) -> bool {
        !self.captured()
            && match self.status() {
                Some("cancelled") => true,
                Some("failed") => self.reference().is_none(),
                _ => false,
            }
    }

    /// Whether Stripe has to say how its payment stands.
    pub fn open(&self) -> bool {
        !self.captured() && !self.closed() && (self.claimed() || self.reference().is_some())
    }

    /// Ends one that is too old and was never submitted (`FailUnsubmitted`), and says
    /// whether one that can still be paid is to be cancelled: it is too old, or Settlement
    /// would not hold its money. None for one that was never quoted.
    pub fn begin(&mut self, at: &str, prepaid: bool) -> Result<Option<bool>, Refused> {
        if self.quote().is_none() {
            return Ok(None);
        }
        let stale = long_before(self.quoted("quotedAt"), at) || !prepaid;
        if stale && !self.claimed() && self.status() == Some("quoted") {
            self.fail("stale_pending", at)?;
        }
        self.freed = self.closed();
        Ok(Some(stale))
    }

    fn fail(&mut self, reason: &str, at: &str) -> Result<(), Refused> {
        let mut failed = self.fact(at)?;
        failed.insert("reason".into(), reason.into());
        self.decide(FAILED, failed)
    }

    /// `closeNeverCreated`, once Stripe said that it has no payment for it. It says the
    /// same of one it was asked for moments ago. Whether the funding is over.
    pub fn never_created(&mut self, at: &str) -> Result<bool, Refused> {
        let asked_long_ago = long_before(self.claimed_at.as_deref(), at);
        if self.reference().is_some() || !asked_long_ago {
            return Ok(false);
        }
        if self.status() == Some("quoted") {
            self.fail("never_created", at)?;
        }
        self.freed = self.closed();
        Ok(self.freed)
    }

    /// `RecordCreated`.
    fn created(&mut self, reference: &str) -> Result<(), Refused> {
        match self.reference() {
            Some(known) if known == reference => Ok(()),
            Some(_) => Err(Refused),
            None => {
                let created = json!({
                    "processorPaymentReference": reference,
                    "processorRedirectUrl": null,
                });
                self.decide(CREATED, object(created))
            }
        }
    }

    /// Records what Stripe says of its payment (`observeProvider`). A capture or a
    /// cancellation that does not count is not recorded, and why it does not is returned.
    pub fn observe(
        &mut self,
        answer: &Answer<'_>,
        at: &str,
    ) -> Result<Option<&'static str>, Refused> {
        self.created(answer.reference)?;
        // The bank may be at work before Stripe reports it.
        let is_processing = self.is_bank() && answer.is_processing;
        let seen = answer.seen.or(is_processing.then_some(Seen::Authorized));
        let Some(seen) = seen else {
            return Ok(None);
        };
        if seen == Seen::Captured && answer.returned {
            return Ok(Some("funding-provider-money-returned"));
        }
        if self.is_for_other_money(seen, answer.amount, answer.currency) {
            return Ok(Some("funding-provider-amount-mismatch"));
        }
        // A failure stands against what was reported late, not against what Stripe has just been asked.
        if is_processing && self.status() == Some("failed") {
            self.decide(AUTHORIZED, self.fact(at)?)?;
            self.restored = true;
            return Ok(None);
        }
        self.saw(seen, answer.failure, at)?;
        Ok(None)
    }

    fn went(&mut self, seen: Seen, failure: Option<&str>, at: &str) -> Result<(), Refused> {
        match seen {
            Seen::Authorized if self.status() == Some("authorized") => Ok(()),
            Seen::Authorized => self.decide(AUTHORIZED, self.fact(at)?),
            Seen::Captured => self.decide(CAPTURED, self.fact(at)?),
            Seen::Failed if self.is_bank() => self.fail(refused_because(failure), at),
            Seen::Failed => self.fail("provider_failed", at),
            Seen::Expired if !self.is_bank() => self.fail("stale_pending", at),
            Seen::Cancelled | Seen::Expired => self.decide(CANCELLED, self.fact(at)?),
        }
    }

    /// Whether Stripe captured or cancelled it for other money than was quoted. A capture has to name its amount. A
    /// cancellation that names none is no different.
    pub fn is_for_other_money(
        &self,
        seen: Seen,
        amount: Option<i64>,
        currency: Option<&str>,
    ) -> bool {
        let is_compared = match seen {
            Seen::Captured => true,
            Seen::Cancelled | Seen::Expired => amount.is_some_and(|cents| cents > 0),
            Seen::Authorized | Seen::Failed => false,
        };
        let due = self.quoted("grossAmount").and_then(minor_units);
        let currency = self.quoted("currencyCode").zip(currency);
        let is_quoted = due.is_some()
            && amount == due
            && currency.is_some_and(|(due, paid)| due.eq_ignore_ascii_case(paid));
        is_compared && !is_quoted
    }

    /// `fact(state, at)`.
    fn fact(&self, at: &str) -> Result<Object, Refused> {
        let quote = self.quote().ok_or(Refused)?;
        let mut fact = Object::new();
        for field in [
            "fundingId",
            "accountId",
            "requestedAmount",
            "feeAmount",
            "grossAmount",
            "currencyCode",
        ] {
            fact.insert(field.into(), quote.get(field).ok_or(Refused)?.clone());
        }
        fact.insert("processorPaymentReference".into(), self.reference().into());
        fact.insert("occurredAt".into(), at.into());
        Ok(fact)
    }
}

/// Whether `then` was more than `PATIENCE_MS` before `at`.
fn long_before(then: Option<&str>, at: &str) -> bool {
    let ms = |time: &str| match time::parse(time) {
        Parsed::Ms(ms) => Some(ms),
        Parsed::NaN | Parsed::Unknown => None,
    };
    let waited = then.and_then(ms).zip(ms(at));
    waited.is_some_and(|(then, at)| at - then > PATIENCE_MS)
}

/// An amount as the incumbent stores it, such as `12.50`, in minor units.
fn minor_units(amount: &str) -> Option<i64> {
    let (whole, fraction) = amount.split_once('.')?;
    let digits = format!("{whole}{fraction}");
    let plain = !whole.is_empty() && digits.bytes().all(|b| b.is_ascii_digit());
    (plain && fraction.len() == 2).then(|| digits.parse().ok())?
}

/// The way back.
fn money(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// A member's text. None when it is absent, empty or not a text.
fn text<'a>(of: &'a Object, field: &str) -> Option<&'a str> {
    of.get(field)?.as_str().filter(|text| !text.is_empty())
}

fn object(value: Value) -> Object {
    match value {
        Value::Object(object) => object,
        _ => unreachable!("every caller writes an object"),
    }
}
