//! What is told of a payment besides its course: disputes, warnings, reviews and who bears them. `decidePayment` for
//! `RecordPaymentDispute`, `RecordPaymentEarlyFraudWarning`, `RecordPaymentFraudReviewOpened`, `RecordPaymentFraudReviewClosed` and
//! `RecordPaymentLiabilityShiftOutcome`. Each is told once, however often Stripe tells of it.

use super::Trouble;
use chase_sets_api_mounts::{money, reports::moment};
use chase_sets_payments_payment_outcome_runner::{
    DISPUTED, Event, LIABILITY_RECORDED, Payment, Status,
};
use chase_sets_projection_runner::{Fact, js};
use chase_sets_stripe::{
    events::{Dispute, Happened, Suspicion},
    payments::Liability,
};
use serde_json::{Value, json};

pub const WARNED: &str = "payments.payment-fraud-warning-received";
pub const REVIEW_OPENED: &str = "payments.payment-fraud-review-opened";
pub const REVIEW_CLOSED: &str = "payments.payment-fraud-review-closed";

/// Which delivery told of it, and when that happened.
#[derive(Clone, Copy, Debug)]
pub struct Source<'a> {
    pub id: &'a str,
    pub at: &'a str,
    /// Stripe's own word for how it stands.
    pub status: &'a str,
}

#[derive(Debug, PartialEq)]
struct Review {
    id: String,
    /// None while it is open.
    closed: Option<Value>,
}

/// What a payment's history has told of these.
#[derive(Debug, Default, PartialEq)]
pub struct Asides {
    /// The deliveries that told of a dispute.
    disputed: Vec<String>,
    /// Stripe's names of the warnings.
    warned: Vec<String>,
    reviews: Vec<Review>,
    borne: Vec<(String, Value)>,
}

fn given(data: &Value, field: &str) -> Option<String> {
    let text = data[field].as_str().filter(|text| !text.is_empty());
    text.map(str::to_owned)
}

/// What of an outcome is compared: whether the same delivery says the same.
fn said(data: &Value) -> Value {
    json!([
        data["threeDSecureRequested"],
        data["status"],
        data["authenticationResult"],
        data["radarRiskLevel"],
    ])
}

/// `normalizeRequiredText`
fn required(text: &str) -> Option<&str> {
    Some(js::trim(text)).filter(|text| !text.is_empty())
}

impl Asides {
    /// `evolvePayment`
    pub fn read(history: &[Fact]) -> Self {
        let mut asides = Self::default();
        for fact in history {
            let data = &fact.payload;
            match fact.kind.as_str() {
                DISPUTED => asides.disputed.extend(given(data, "providerEventId")),
                WARNED => asides.warned.extend(given(data, "earlyFraudWarningId")),
                REVIEW_OPENED | REVIEW_CLOSED => {
                    let Some(id) = given(data, "providerReviewId") else {
                        continue;
                    };
                    let is_closed = fact.kind == REVIEW_CLOSED;
                    let closed = is_closed.then(|| data["outcome"].clone());
                    asides.reviews.retain(|review| review.id != id);
                    asides.reviews.push(Review { id, closed });
                }
                LIABILITY_RECORDED => {
                    let Some(id) = given(data, "providerEventId") else {
                        continue;
                    };
                    asides.borne.retain(|(of, _)| *of != id);
                    asides.borne.push((id, said(data)));
                }
                _ => {}
            }
        }
        asides
    }

    /// `RecordPaymentDispute`
    pub fn dispute(
        &self,
        payment: &Payment,
        source: Source<'_>,
        (object, charge): (Option<&str>, Option<&str>),
        dispute: &Dispute,
        told: Option<&str>,
    ) -> Result<Option<Event>, Trouble> {
        let status =
            required(source.status).ok_or(Trouble::Refused("Processor status is required."))?;
        let delivery = required(source.id);
        if delivery.is_some_and(|id| self.disputed.iter().any(|own| own == id)) {
            return Ok(None);
        }
        // Whatever is refunded or in dispute was captured before.
        if !matches!(
            payment.status,
            Status::Captured | Status::Refunded | Status::Disputed
        ) {
            return Err(Trouble::Refused("Only captured payments can be disputed."));
        }
        let amount = match dispute.amount {
            Some(cents) if cents.fract() == 0.0 && cents < 9e15 => {
                money::amount(cents as i64).into()
            }
            Some(_) => return Err(Trouble::of("a dispute is of a part of a cent")),
            None => payment.recorded("amount").cloned().unwrap_or_default(),
        };
        let mut fact = shared(payment);
        let own = json!({
            "sellerPayouts": payouts(payment),
            "amount": amount,
            "currencyCode": payment.recorded("currencyCode"),
            "providerEventId": delivery,
            "providerDisputeId":
                object.map_or_else(|| format!("{}-dispute", payment.id()), str::to_owned),
            "providerChargeReference": charge,
            "processorStatus": status,
            "disputeStatus": told,
            "disputeMessage": dispute.status,
            "disputeLifecycleState": dispute.lifecycle,
            "disputeReason": dispute.reason,
            "disputeEvidenceDueAt": moment(&dispute.due_by)?,
            "disputedAt": source.at,
        });
        add(&mut fact, own);
        Ok(Some((DISPUTED, fact)))
    }

    /// `RecordPaymentEarlyFraudWarning`
    pub fn warn(
        &self,
        payment: &Payment,
        source: Source<'_>,
        (object, charge): (Option<&str>, Option<&str>),
        suspicion: &Suspicion,
    ) -> Result<Option<Event>, ()> {
        let id = required(object.unwrap_or(source.id)).ok_or(())?;
        if self.warned.iter().any(|own| own == id) {
            return Ok(None);
        }
        let mut fact = shared(payment);
        let own = json!({
            "sellerPayouts": payouts(payment),
            "providerEventId": required(source.id).ok_or(())?,
            "earlyFraudWarningId": id,
            "providerChargeReference": charge,
            "processorStatus": required(source.status).ok_or(())?,
            "fraudType": suspicion.reason,
            "chargeDisputed": suspicion.is_disputed.unwrap_or_default(),
            "receivedAt": source.at,
        });
        add(&mut fact, own);
        Ok(Some((WARNED, fact)))
    }

    /// `RecordPaymentFraudReviewOpened` and `RecordPaymentFraudReviewClosed`. None for one that is known, an error for
    /// one that lacks what it needs.
    pub fn review(
        &self,
        payment: &Payment,
        source: Source<'_>,
        happened: Happened,
        (object, charge): (Option<&str>, Option<&str>),
        suspicion: &Suspicion,
    ) -> Result<Option<Event>, ()> {
        let id = required(object.unwrap_or(source.id)).ok_or(())?;
        let known = self.reviews.iter().find(|review| review.id == id);
        let has_closed = happened == Happened::ReviewClosed;
        let outcome = json!(suspicion.outcome);
        let is_told = known.is_some_and(|review| match &review.closed {
            None => !has_closed,
            Some(closed) => has_closed && *closed == outcome,
        });
        if is_told {
            return Ok(None);
        }
        let mut fact = shared(payment);
        let own = json!({
            "sellerPayouts": payouts(payment),
            "providerEventId": required(source.id).ok_or(())?,
            "providerReviewId": id,
            "providerChargeReference": charge,
            "processorStatus": required(source.status).ok_or(())?,
            "reason": suspicion.reason,
        });
        add(&mut fact, own);
        Ok(Some(if has_closed {
            add(
                &mut fact,
                json!({ "outcome": outcome, "closedAt": source.at }),
            );
            (REVIEW_CLOSED, fact)
        } else {
            add(&mut fact, json!({ "openedAt": source.at }));
            (REVIEW_OPENED, fact)
        }))
    }

    /// `RecordPaymentLiabilityShiftOutcome`: unlike the reconciliation, this asks what the same delivery said before.
    pub fn bear(
        &self,
        payment: &Payment,
        source: Source<'_>,
        liability: &Liability,
    ) -> Result<Option<Event>, ()> {
        let id = required(source.id).ok_or(())?;
        let own = json!({
            "providerEventId": id,
            "threeDSecureRequested": liability.requested,
            "status": liability.status,
            "authenticationResult": liability.result,
            "radarRiskLevel": liability.risk,
            "recordedAt": source.at,
        });
        let known = self.borne.iter().find(|(of, _)| of == id);
        if known.is_some_and(|(_, known)| *known == said(&own)) {
            return Ok(None);
        }
        let mut fact = shared(payment);
        add(&mut fact, own);
        Ok(Some((LIABILITY_RECORDED, fact)))
    }
}

/// What each of them repeats of the payment.
fn shared(payment: &Payment) -> Value {
    json!({
        "paymentId": payment.id(),
        "orderIds": payment.orders(),
        "buyerAccountId": payment.buyer(),
        "processorName": payment.processor(),
        "processorPaymentReference": payment.reference(),
    })
}

fn payouts(payment: &Payment) -> Value {
    let payouts = payment.recorded("sellerPayouts");
    let payouts = payouts.filter(|payouts| !payouts.is_null());
    payouts.cloned().unwrap_or_else(|| json!([]))
}

fn add(fact: &mut Value, own: Value) {
    if let (Value::Object(fact), Value::Object(own)) = (fact, own) {
        fact.extend(own);
    }
}
