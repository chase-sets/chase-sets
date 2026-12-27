//! What Stripe says of a payment, against what Payments has recorded of it. Ordering's
//! deadline job settles with it whether an order was paid after all. See the README.
use chase_sets_projection_runner::{
    Fact, js,
    time::{self, Parsed},
};
use chase_sets_stripe::payments::{self, Liability, Outcome, Returned};
use serde_json::{Map, Value, json};

#[cfg(feature = "native-postgres")]
pub mod postgres;
mod reason;
#[cfg(test)]
mod tests;

pub use reason::Reason;
use reason::*;

pub const RECORDED: &str = "payments.payment.creation-recorded.v1";
pub const ATTACHED: &str = "payments.payment.provider-session-attached.v1";
pub const REJECTED: &str = "payments.payment.provider-rejected.v1";
pub const CREATED: &str = "payments.payment-created";
pub const AUTHORIZED: &str = "payments.payment-authorized";
pub const CAPTURED: &str = "payments.payment-captured";
pub const FAILED: &str = "payments.payment-failed";
pub const CANCELLED: &str = "payments.payment-cancelled";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const DISPUTED: &str = "payments.payment-disputed";
pub const LIABILITY_RECORDED: &str = "payments.payment-liability-shift-recorded";
/// The facts of a payment that change nothing this job reads.
const OTHERS: [&str; 7] = [
    "payments.payment-refund-requested",
    "payments.payment-dispute-evidence-submitted",
    "payments.payment-dispute-evidence-unavailable",
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
    "payments.csat-outcome-fact.v1",
];

const STRIPE: &str = "stripe";
const BALANCE_CREDIT: &str = "balance-credit";
/// Why a payment failed that Stripe never took.
const CREATION_REJECTED: &str = "payment_creation_rejected";
/// The ways a payment can be created (`PaymentCreationAttempt["branch"]`).
const BRANCHES: [&str; 5] = [
    "balance",
    "checkout-session",
    "saved",
    "agentic",
    "buyer-inline",
];

/// An event a command decided: its type and payload.
pub type Event = (&'static str, Value);

type Object = Map<String, Value>;

/// How a payment stands (`PaymentStatus`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    /// Stripe was, or was about to be, asked for it, and no answer is recorded.
    ProviderPending,
    PendingConfirmation,
    Captured,
    Failed,
    Cancelled,
    /// All of it or a part.
    Refunded,
    Disputed,
}

/// A payment as its facts leave it (`PaymentState`), those decided since included.
#[derive(Debug, Clone, PartialEq)]
pub struct Payment {
    /// The first fact of it.
    root: Object,
    pub status: Status,
    /// What it is at Stripe, and what Stripe calls it.
    kind: Option<String>,
    reference: Option<String>,
    attached: bool,
    authorized: bool,
    captured: bool,
    failure: Option<String>,
    /// The last word on who bears a dispute of it.
    liability: Option<Object>,
    /// What the commands decided and nobody has recorded yet.
    pub decided: Vec<Event>,
}

impl Payment {
    /// `evolvePayment` over a whole stream. None for a stream without facts.
    pub fn read(history: &[Fact]) -> Result<Option<Self>, Reason> {
        let Some((first, rest)) = history.split_first() else {
            return Ok(None);
        };
        let mut payment = Self::root(&first.kind, first.payload.as_object().ok_or(UNREADABLE)?)?;
        for fact in rest {
            payment.apply(&fact.kind, fact.payload.as_object().ok_or(UNREADABLE)?)?;
        }
        Ok(Some(payment))
    }

    fn root(kind: &str, data: &Object) -> Result<Self, Reason> {
        // Whether it was recorded before Stripe made it.
        let awaited = match kind {
            RECORDED => true,
            CREATED => false,
            _ => return Err(NOT_CREATED),
        };
        let branch = text(data, "branch");
        if awaited && !branch.is_some_and(|branch| BRANCHES.contains(&branch)) {
            return Err(UNREADABLE);
        }
        for field in [
            "paymentId",
            "buyerAccountId",
            "amount",
            "processorAmount",
            "marketplaceSalesFeeAmount",
            "marketplaceCheckoutFeeAmount",
            "sellerNetAmount",
            "currencyCode",
            "processorName",
            "createdAt",
        ] {
            text(data, field).ok_or(INCOMPLETE)?;
        }
        let orders = data.get("orderIds").and_then(Value::as_array);
        if !orders.is_some_and(|orders| orders.iter().all(Value::is_string)) {
            return Err(UNREADABLE);
        }
        let known = |field| match awaited {
            true => None,
            false => text(data, field).map(str::to_owned),
        };
        Ok(Self {
            status: match awaited {
                true => Status::ProviderPending,
                false => Status::PendingConfirmation,
            },
            kind: known("processorPaymentKind"),
            reference: known("processorPaymentReference"),
            root: data.clone(),
            attached: false,
            authorized: false,
            captured: false,
            failure: None,
            liability: None,
            decided: Vec::new(),
        })
    }

    fn apply(&mut self, kind: &str, data: &Object) -> Result<(), Reason> {
        let given = |field| text(data, field).map(str::to_owned);
        let awaited =
            self.status == Status::ProviderPending && text(data, "paymentId") == Some(self.id());
        match kind {
            // It repeats, for other contexts, what was recorded before Stripe was asked.
            CREATED if self.attached => {}
            RECORDED | CREATED => return Err(SECOND_ROOT),
            ATTACHED if awaited => {
                self.status = Status::PendingConfirmation;
                self.kind = given("processorPaymentKind");
                self.reference = given("processorPaymentReference");
                self.attached = true;
            }
            ATTACHED => return Err(ODD_ATTACHMENT),
            REJECTED if awaited => {
                self.status = Status::Failed;
                self.reference = given("processorPaymentReference");
                self.kind = self.reference.as_ref().map(|_| "payment-intent".into());
                self.failure = Some(CREATION_REJECTED.into());
            }
            REJECTED => return Err(ODD_REJECTION),
            AUTHORIZED => self.authorized = true,
            CAPTURED => {
                self.status = Status::Captured;
                self.captured = true;
                self.failure = None;
            }
            FAILED => {
                self.status = Status::Failed;
                self.failure = given("failureCode");
            }
            CANCELLED => self.status = Status::Cancelled,
            REFUNDED => {
                self.status = Status::Refunded;
                self.failure = None;
            }
            DISPUTED => {
                self.status = Status::Disputed;
                self.failure = given("disputeStatus");
            }
            LIABILITY_RECORDED => self.liability = Some(data.clone()),
            _ if OTHERS.contains(&kind) => {}
            _ => return Err(UNREADABLE),
        }
        Ok(())
    }

    fn decide(&mut self, kind: &'static str, data: Object) -> Result<(), Reason> {
        self.apply(kind, &data)?;
        self.decided.push((kind, Value::Object(data)));
        Ok(())
    }

    fn field(&self, field: &str) -> &str {
        text(&self.root, field).unwrap_or_default()
    }

    pub fn id(&self) -> &str {
        self.field("paymentId")
    }

    pub fn buyer(&self) -> &str {
        self.field("buyerAccountId")
    }

    pub fn orders(&self) -> Vec<&str> {
        let orders = self.root.get("orderIds").and_then(Value::as_array);
        let orders = orders.into_iter().flatten();
        orders.filter_map(Value::as_str).collect()
    }

    /// What Stripe calls it, once that is known.
    pub fn reference(&self) -> Option<&str> {
        self.reference.as_deref()
    }

    /// Whether it was ever captured, whatever became of it since.
    pub fn captured(&self) -> bool {
        self.captured
    }

    /// Whether wallet credit paid for all of it.
    pub fn by_credit(&self) -> bool {
        self.kind.as_deref() == Some(BALANCE_CREDIT)
    }

    /// Whether it is a payment of `buyer` for `order`, among others.
    pub fn pays(&self, order: &str, buyer: &str) -> bool {
        self.buyer() == buyer && self.orders().contains(&order)
    }

    /// Whether Stripe is to collect just what `seen` says, or has collected it.
    fn same_amount(&self, seen: &payments::Payment) -> bool {
        let own = cents(self.field("processorAmount"));
        own.is_some() && seen.amount == own
    }

    fn same_currency(&self, seen: &payments::Payment) -> bool {
        let own = self.field("currencyCode");
        let seen = seen.currency.as_deref();
        seen.is_some_and(|seen| seen.eq_ignore_ascii_case(own))
    }

    /// Why `seen` is not this payment (`providerResultMismatch`).
    pub fn mismatch(&self, seen: &payments::Payment) -> Option<Reason> {
        let other = |id: &String| id != self.id();
        if self.field("processorName") != STRIPE {
            Some(OTHER_PROCESSOR)
        } else if self.reference() != Some(&seen.reference) {
            Some(OTHER_REFERENCE)
        } else if seen.payment_id.as_ref().is_some_and(other) {
            Some(OTHER_PAYMENT)
        } else {
            None
        }
    }

    /// Why a capture that Stripe reports cannot be recorded as this payment's
    /// (`captureMismatch`). Once one is recorded, what is returned of it has its own facts.
    pub fn capture_mismatch(&self, seen: &payments::Payment) -> Option<Reason> {
        if seen.outcome != Outcome::Captured {
            None
        } else if !self.captured && seen.returned.is_some() {
            Some(CAPTURE_RETURNED)
        } else if !self.same_amount(seen) || !self.same_currency(seen) {
            Some(OTHER_CAPTURE)
        } else {
            None
        }
    }

    /// Whether it failed here and Stripe has returned all it collected, so that both agree
    /// that nothing was paid (`hasNothingLeftToRecord`).
    pub fn nothing_left(&self, seen: &payments::Payment) -> bool {
        self.status == Status::Failed
            && seen.outcome == Outcome::Captured
            && seen.returned == Some(Returned::All)
            && self.mismatch(seen).is_none()
    }

    /// Whether `seen` is still what this payment calls a payment intent or a session.
    pub fn same_kind(&self, seen: &payments::Payment) -> bool {
        self.kind.as_deref() == Some(seen.kind.as_str())
    }

    /// What Stripe said of it at `at` (`applyProviderPaymentResult`), when that is neither
    /// a `mismatch` nor a `capture_mismatch`. A reason means that it still waits for its
    /// buyer or its bank.
    pub fn record(&mut self, seen: &payments::Payment, at: &str) -> Result<Option<Reason>, Reason> {
        match seen.outcome {
            Outcome::Pending | Outcome::Unknown => {
                let waits = self.status == Status::PendingConfirmation;
                return Ok(waits.then_some(STILL_PENDING));
            }
            Outcome::Authorized => self.authorize(&seen.status, at)?,
            Outcome::Captured => self.capture(&seen.status, at)?,
            Outcome::Failed => self.fail(seen, at)?,
            Outcome::Cancelled => self.cancel(at)?,
        }
        if let Some(liability) = &seen.liability {
            self.bear(seen, liability, at)?;
        }
        Ok(None)
    }

    /// `RecordPaymentAuthorization`.
    fn authorize(&mut self, status: &str, at: &str) -> Result<(), Reason> {
        if self.status == Status::ProviderPending {
            return Err(NOT_ATTACHED);
        }
        if self.captured || self.authorized || self.status == Status::Cancelled {
            return Ok(());
        }
        let authorized = json!({
            "paymentId": self.id(),
            "processorStatus": status,
            "authorizedAt": at,
        });
        self.decide(AUTHORIZED, object(authorized))
    }

    /// `RecordPaymentCapture`.
    fn capture(&mut self, status: &str, at: &str) -> Result<(), Reason> {
        match self.status {
            Status::Captured => return Ok(()),
            Status::ProviderPending => return Err(NOT_ATTACHED),
            Status::Cancelled => return Err(CAPTURED_WHEN_CANCELLED),
            Status::Failed => self.capturable_after_failure()?,
            Status::Refunded => return Err(CAPTURED_WHEN_REFUNDED),
            Status::Disputed => return Err(CAPTURED_WHEN_DISPUTED),
            Status::PendingConfirmation => {}
        }
        let mut fact = self.repeated(status);
        for (field, otherwise) in [
            ("authenticityFeeAmount", "0.00".into()),
            ("sourceContext", Value::Null),
        ] {
            fact.insert(field.into(), self.known(field).unwrap_or(otherwise));
        }
        fact.insert("capturedAt".into(), at.into());
        self.decide(CAPTURED, fact)
    }

    /// `assertCapturableAfterFailure`: the wallet credit it used went back to its buyer when
    /// it failed.
    fn capturable_after_failure(&self) -> Result<(), Reason> {
        let used = self.known("balanceCreditAmount");
        let used = used.as_ref().map_or(Some(0), |used| cents(used.as_str()?));
        if self.captured {
            Err(ALREADY_CAPTURED)
        } else if self.failure.as_deref() == Some(CREATION_REJECTED) {
            Err(NEVER_ACCEPTED)
        } else if used != Some(0) {
            Err(CREDIT_RETURNED)
        } else {
            Ok(())
        }
    }

    /// `RecordPaymentFailure`, of nothing that was ever captured.
    fn fail(&mut self, seen: &payments::Payment, at: &str) -> Result<(), Reason> {
        match self.status {
            Status::Failed => return Ok(()),
            Status::ProviderPending => return Err(NOT_ATTACHED),
            _ if self.captured => return Err(FAILED_WHEN_CAPTURED),
            Status::Cancelled => return Err(FAILED_WHEN_CANCELLED),
            _ => {}
        }
        let mut fact = self.repeated(&seen.status);
        fact.insert("failureCode".into(), json!(seen.failure_code));
        fact.insert("failureMessage".into(), json!(seen.failure_message));
        fact.insert("failedAt".into(), at.into());
        self.decide(FAILED, fact)
    }

    /// `CancelPayment`.
    fn cancel(&mut self, at: &str) -> Result<(), Reason> {
        match self.status {
            Status::ProviderPending => Err(NOT_ATTACHED),
            Status::Cancelled => Ok(()),
            _ if self.captured => Err(CANCELLED_WHEN_CAPTURED),
            _ => {
                let cancelled = json!({ "paymentId": self.id(), "cancelledAt": at });
                self.decide(CANCELLED, object(cancelled))
            }
        }
    }

    /// `RecordPaymentLiabilityShiftOutcome`, unless the last one that anybody recorded said
    /// the same.
    fn bear(
        &mut self,
        seen: &payments::Payment,
        liability: &Liability,
        at: &str,
    ) -> Result<(), Reason> {
        let said = object(json!({
            "threeDSecureRequested": liability.requested,
            "status": liability.status,
            "authenticationResult": liability.result,
            "radarRiskLevel": liability.risk,
        }));
        let same = |last: &Object| {
            let mut said = said.iter();
            said.all(|(field, value)| last.get(field).unwrap_or(&Value::Null) == value)
        };
        if self.liability.as_ref().is_some_and(same) {
            return Ok(());
        }
        let mut fact = object(json!({
            "paymentId": self.id(),
            "orderIds": self.orders(),
            "buyerAccountId": self.buyer(),
            "processorName": self.field("processorName"),
            "processorPaymentReference": self.reference(),
            "providerEventId": format!("{}:{}:{at}", seen.reference, seen.status),
            "recordedAt": at,
        }));
        fact.extend(said);
        self.decide(LIABILITY_RECORDED, fact)
    }

    /// The fields that its capture and its failure both repeat. One that was never
    /// recorded stays out, as `JSON.stringify` leaves it.
    fn repeated(&self, status: &str) -> Object {
        let mut fact = Object::new();
        for field in [
            "paymentId",
            "orderIds",
            "buyerAccountId",
            "amount",
            "balanceCreditAmount",
            "processorAmount",
            "marketplaceSalesFeeAmount",
            "marketplaceCheckoutFeeAmount",
            "sellerNetAmount",
            "currencyCode",
            "processorName",
        ] {
            if let Some(value) = self.root.get(field) {
                fact.insert(field.into(), value.clone());
            }
        }
        for field in [
            "marketplaceCheckoutFeePolicyVersion",
            "marketplaceCheckoutFeeQuoteFingerprint",
            "paymentMethodCategory",
        ] {
            fact.insert(field.into(), self.known(field).unwrap_or_default());
        }
        let payout = self.known("sellerPayoutAmount");
        let payout = payout.or_else(|| self.known("sellerNetAmount"));
        let payouts = self.known("sellerPayouts").unwrap_or_else(|| json!([]));
        fact.insert("sellerPayoutAmount".into(), payout.unwrap_or_default());
        fact.insert("sellerPayouts".into(), payouts);
        fact.insert("processorPaymentReference".into(), self.reference().into());
        fact.insert("processorStatus".into(), status.into());
        fact
    }

    /// A field of its first fact that is neither absent nor null.
    fn known(&self, field: &str) -> Option<Value> {
        self.root
            .get(field)
            .filter(|value| !value.is_null())
            .cloned()
    }

    /// Whether its creation was rejected, so that it never was a payment.
    pub fn rejected(&self) -> bool {
        self.failure.as_deref() == Some(CREATION_REJECTED) && !self.attached
    }

    /// When it was recorded, as its fact says it.
    pub fn created_at(&self) -> &str {
        self.field("createdAt")
    }
}

/// `tryMoneyToCents`.
fn cents(amount: &str) -> Option<i64> {
    let amount = js::trim(amount);
    let (whole, part) = amount.split_once('.').unwrap_or((amount, "0"));
    let digits = |of: &str| !of.is_empty() && of.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || !digits(part) || part.len() > 2 {
        return None;
    }
    let cents: i64 = format!("{whole}{part:0<2}").parse().ok()?;
    Some(cents).filter(|cents| *cents <= 999_999_999_999)
}

fn ms(at: &str) -> Option<i64> {
    match time::parse(at) {
        Parsed::Ms(ms) => Some(ms),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

/// A field's text. None when it is absent, empty or not a text.
fn text<'a>(of: &'a Object, field: &str) -> Option<&'a str> {
    of.get(field)?.as_str().filter(|text| !text.is_empty())
}

fn object(value: Value) -> Object {
    match value {
        Value::Object(object) => object,
        _ => unreachable!("every caller writes an object"),
    }
}
