//! A refund as its facts leave it (`evolveRefund`), and the two commands that reserve one
//! (`RequestRefund`, and `RecordRefundIssued` for one Stripe has no part in).
use crate::{
    Data, Event, Refusal, Stop, cents, data, money, optional, release::Release, rule, text, texts,
};
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Value, json};

pub const REQUESTED: &str = "payments.refund-requested";
pub const ISSUED: &str = "payments.refund-issued";
pub const FAILED: &str = "payments.refund-failed";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    Requested,
    Issued,
    Failed,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Refund {
    root: Data,
    orders: Vec<String>,
    pub cents: i64,
    pub standing: Standing,
    /// What the processor calls it.
    reference: Option<String>,
}

/// What a refund is asked for with.
#[derive(Debug, Clone, Copy)]
pub struct Terms<'a> {
    pub refund: &'a str,
    pub payment: &'a str,
    pub orders: &'a [String],
    pub currency: &'a str,
    pub reason: &'a str,
    pub processor: &'a str,
}

pub fn stream(refund: &str) -> String {
    format!("payments.refund-{refund}")
}

/// None for a refund nobody asked for.
pub fn fold(history: &[Fact]) -> Result<Option<Refund>, Stop> {
    let mut refund: Option<Refund> = None;
    for fact in history {
        match (fact.kind.as_str(), &mut refund) {
            (REQUESTED, state @ None) => *state = Some(Refund::begun(data(fact)?)?),
            (ISSUED, Some(refund)) => {
                refund.standing = Standing::Issued;
                let reference = optional(data(fact)?, "processorRefundReference")?;
                refund.reference = reference.map(str::to_owned);
            }
            (FAILED, Some(refund)) => refund.standing = Standing::Failed,
            _ => return Err(Stop::Data),
        }
    }
    Ok(refund)
}

const OTHER: &str = "Refund request does not match the existing refund.";

impl Refund {
    pub fn begun(data: &Data) -> Result<Self, Stop> {
        Ok(Self {
            root: data.clone(),
            orders: texts(data.get("orderIds"))?,
            cents: cents(text(data, "amount")?).ok_or(Stop::Data)?,
            standing: Standing::Requested,
            reference: None,
        })
    }

    /// What the processor calls it, once that is known.
    pub fn reference(&self) -> Option<&str> {
        self.reference.as_deref().filter(|of| !of.is_empty())
    }

    /// Whether `processor` gives it back of this payment, in this currency and for these orders.
    pub fn is_paid_out_of(
        &self,
        payment: &str,
        processor: &str,
        currency: &str,
        orders: &[String],
    ) -> bool {
        let says = |field, value| text(&self.root, field) == Ok(value);
        says("paymentId", payment)
            && says("processorName", processor)
            && says("currencyCode", currency)
            && self.orders == orders
    }

    /// Whether it was asked for with these terms, whatever its amount and causation.
    fn is_for(&self, terms: Terms<'_>) -> bool {
        let says = |field, value| text(&self.root, field) == Ok(value);
        says("paymentId", terms.payment)
            && self.orders == terms.orders
            && says("currencyCode", terms.currency)
            && says("reason", terms.reason)
            && says("processorName", terms.processor)
    }

    /// Refuses another refund under an id that is issued.
    pub fn issued_for(&self, terms: Terms<'_>) -> Result<(), Refusal> {
        rule(self.is_for(terms), OTHER)
    }

    /// `RecordRefundIssued`. None when it is issued.
    pub fn issue(
        &self,
        reference: &str,
        status: &str,
        credit: i64,
        at: &str,
    ) -> Result<Option<Event>, Refusal> {
        if self.standing == Standing::Issued {
            return Ok(None);
        }
        rule(
            credit <= self.cents,
            "Wallet balance refund cannot exceed the refund amount.",
        )?;
        let mut fact = self.root.clone();
        fact.remove("requestedAt");
        fact.retain(|field, value| field != "causation" || !value.is_null());
        fact.insert("processorRefundReference".into(), reference.into());
        fact.insert("processorStatus".into(), status.into());
        if credit > 0 {
            fact.insert("balanceCreditRefundAmount".into(), money(credit)?.into());
        }
        fact.insert("issuedAt".into(), at.into());
        Ok(Some((ISSUED, Value::Object(fact))))
    }
}

/// `RequestRefund` of `cents`. None when `existing` is the same refund.
///
/// The two causations are compared by value (`refundCausationsEqual`): the database does not
/// keep the order of a stored one's members.
pub fn request(
    existing: Option<&Refund>,
    terms: Terms<'_>,
    cents: i64,
    release: Option<&Release>,
    at: &str,
) -> Result<Option<Event>, Refusal> {
    rule(cents > 0, "Refund amount must be greater than zero.")?;
    let currency = js::trim(terms.currency).to_lowercase();
    rule(currency == "usd", "Only USD payments are supported.")?;
    let processor = js::trim(terms.processor).to_lowercase();
    rule(processor == "stripe", "Only Stripe payments are supported.")?;
    let terms = Terms {
        currency: &currency,
        processor: &processor,
        ..terms
    };
    let causation = release.map(|release| release.causation(cents, &currency));
    let causation = causation.transpose()?;
    if let Some(existing) = existing {
        let stored = existing.root.get("causation").filter(|of| !of.is_null());
        rule(
            existing.is_for(terms) && existing.cents == cents && stored == causation.as_ref(),
            OTHER,
        )?;
        return Ok(None);
    }
    let mut fact = json!({
        "refundId": terms.refund,
        "paymentId": terms.payment,
        "orderIds": terms.orders,
        "amount": money(cents)?,
        "currencyCode": terms.currency,
        "reason": terms.reason,
        "processorName": terms.processor,
        "requestedAt": at,
    });
    if let Some(causation) = causation {
        fact["causation"] = causation;
    }
    Ok(Some((REQUESTED, fact)))
}
