//! Payments' `payments.reconciliation` as a leased scheduled job. It finds out from
//! Stripe what became of the payments, and of everything else that was asked of Stripe
//! for one, that nobody has settled. See the README for its rules.
use chase_sets_projection_runner::{
    Fact,
    time::{self, Parsed},
};
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use chase_sets_stripe::payments::{self, Liability, Outcome, Returned};
use serde_json::{Map, Value, json};

pub mod creation;
#[cfg(feature = "native-postgres")]
pub mod postgres;
mod reason;
pub mod refund;
pub mod replay;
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
pub const REFUND_REQUESTED: &str = "payments.payment-refund-requested";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const DISPUTED: &str = "payments.payment-disputed";
pub const LIABILITY_RECORDED: &str = "payments.payment-liability-shift-recorded";
/// The facts of a payment that change nothing this job reads.
const OTHERS: [&str; 6] = [
    "payments.payment-dispute-evidence-submitted",
    "payments.payment-dispute-evidence-unavailable",
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
    "payments.csat-outcome-fact.v1",
];

const STRIPE: &str = "stripe";
const BALANCE_CREDIT: &str = "balance-credit";
const INTENT: &str = "payment-intent";
/// Why a payment failed that Stripe never took.
const CREATION_REJECTED: &str = "payment_creation_rejected";
/// How long after Stripe was first asked for a payment it may be asked again
/// (`CREATE_REPLAY_MS`).
pub const RESENDING_MS: i64 = 15 * 60 * 1000;
/// How long after that the request that recorded the payment can still be on its way
/// (`REQUEST_ON_ITS_WAY_MS`).
pub(crate) const ON_ITS_WAY_MS: i64 = 75 * 1000;
/// How long Stripe's search can miss a payment, and as long again (`SEARCH_BEHIND_MS`).
pub(crate) const SEARCH_BEHIND_MS: i64 = 2 * 60 * 60 * 1000;
/// What is recorded of a payment only before Stripe is asked for it
/// (`PaymentCreationAttempt`).
const ATTEMPT: [&str; 9] = [
    "branch",
    "operationKey",
    "idempotencyKey",
    "wireKey",
    "providerRequestedAt",
    "window",
    "journalDeadline",
    "providerRequestDigest",
    "recipe",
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

/// The way a payment was to be created (`PaymentCreationAttempt["branch"]`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Branch {
    /// Wallet credit pays for all of it, so Stripe has no part in it.
    Balance,
    Session,
    Saved,
    Agentic,
    Inline,
}

impl Branch {
    fn read(branch: &str) -> Option<Self> {
        Some(match branch {
            "balance" => Self::Balance,
            "checkout-session" => Self::Session,
            "saved" => Self::Saved,
            "agentic" => Self::Agentic,
            "buyer-inline" => Self::Inline,
            _ => return None,
        })
    }

    /// As a payment's first fact names it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Balance => "balance",
            Self::Session => "checkout-session",
            Self::Saved => "saved",
            Self::Agentic => "agentic",
            Self::Inline => "buyer-inline",
        }
    }

    /// `creationPaymentKind`.
    fn kind(self) -> &'static str {
        match self {
            Self::Balance => BALANCE_CREDIT,
            Self::Session => "checkout-session",
            Self::Saved | Self::Agentic | Self::Inline => INTENT,
        }
    }

    /// The kind of the operation that creates it.
    pub fn operation(self) -> &'static str {
        match self {
            Self::Balance => "balance-credit-capture",
            _ => "payment-session-create",
        }
    }

    /// Whether what was sent to Stripe for it is known in full, and so can be sent again.
    pub fn repeatable(self) -> bool {
        matches!(self, Self::Session | Self::Saved)
    }
}

/// What the wallet credit a payment uses needs, once it is known whether the payment was
/// made (`settleWallet`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Credit {
    /// It uses none.
    Unused,
    /// The payment was never made, so its hold is released.
    Release,
    /// The payment waits to be confirmed, so its hold gets an expiry.
    Expire,
    /// Settlement releases the hold by itself, for this reason.
    Ended(&'static str),
    /// Nothing is known to be right.
    Unclear,
}

/// A refund of a payment, as the payment's own facts have it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Part {
    refund: String,
    /// What Stripe is to give back of it, or gave back, in minor units. The rest is wallet
    /// credit.
    cents: i64,
}

impl Part {
    fn read(data: &Object) -> Result<Option<Self>, Reason> {
        let Some(refund) = text(data, "refundId") else {
            return Ok(None);
        };
        let cents = |field| text(data, field).map(|cents| signed_cents(cents).ok_or(UNREADABLE));
        let all = cents("amount").ok_or(UNREADABLE)??;
        let credit = cents("balanceCreditRefundAmount").unwrap_or(Ok(0))?;
        Ok(Some(Self {
            refund: refund.to_owned(),
            cents: all - credit,
        }))
    }
}

/// A payment as its facts leave it (`PaymentState`), those decided since included.
#[derive(Debug, Clone, PartialEq)]
pub struct Payment {
    /// The first fact of it.
    root: Object,
    /// None for one that was recorded only after Stripe had made it.
    pub branch: Option<Branch>,
    pub status: Status,
    /// What it is at Stripe, and what Stripe calls it.
    kind: Option<String>,
    reference: Option<String>,
    attached: bool,
    authorized: bool,
    captured: bool,
    /// Whether it failed and was not captured since, even if it was cancelled after that.
    failed: bool,
    failure: Option<String>,
    /// The refunds that were asked for and are not issued yet, and those that are.
    requested: Vec<Part>,
    issued: Vec<Part>,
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
        let branch = match kind {
            RECORDED => {
                let branch = text(data, "branch").and_then(Branch::read);
                Some(branch.ok_or(UNREADABLE)?)
            }
            CREATED => None,
            _ => return Err(NOT_CREATED),
        };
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
        let known = |field| match branch {
            Some(_) => None,
            None => text(data, field).map(str::to_owned),
        };
        Ok(Self {
            status: match branch {
                Some(_) => Status::ProviderPending,
                None => Status::PendingConfirmation,
            },
            kind: known("processorPaymentKind"),
            reference: known("processorPaymentReference"),
            root: data.clone(),
            branch,
            attached: false,
            authorized: false,
            captured: false,
            failed: false,
            failure: None,
            requested: Vec::new(),
            issued: Vec::new(),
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
                self.kind = self.reference.as_ref().map(|_| INTENT.into());
                self.failure = Some(CREATION_REJECTED.into());
            }
            REJECTED => return Err(ODD_REJECTION),
            AUTHORIZED => self.authorized = true,
            CAPTURED => {
                self.status = Status::Captured;
                self.captured = true;
                self.failed = false;
                self.failure = None;
            }
            FAILED => {
                self.status = Status::Failed;
                self.failed = true;
                self.failure = given("failureCode");
            }
            CANCELLED => self.status = Status::Cancelled,
            REFUND_REQUESTED => {
                let part = Part::read(data)?.ok_or(UNREADABLE)?;
                if !self.requested.iter().any(|own| own.refund == part.refund) {
                    self.requested.push(part);
                }
            }
            REFUNDED => {
                self.status = Status::Refunded;
                self.failure = None;
                if let Some(part) = Part::read(data)? {
                    self.requested.retain(|own| own.refund != part.refund);
                    self.issued.push(part);
                }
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

    pub fn processor(&self) -> &str {
        self.field("processorName")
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

    /// What it is at Stripe, once that is known.
    pub fn kind(&self) -> Option<&str> {
        self.kind.as_deref()
    }

    /// Whether what Stripe made for it is recorded, for one that was recorded before that.
    pub fn is_attached(&self) -> bool {
        self.attached
    }

    /// A field of the first fact of it.
    pub fn recorded(&self, field: &str) -> Option<&Value> {
        self.root.get(field)
    }

    /// Whether it was ever captured, whatever became of it since.
    pub fn captured(&self) -> bool {
        self.captured
    }

    /// Whether wallet credit paid for all of it.
    pub fn by_credit(&self) -> bool {
        self.kind.as_deref() == Some(BALANCE_CREDIT)
    }

    /// What Stripe is to give back for the refund `id`, in minor units
    /// (`processorRefundPart`). None for one of which the payment has recorded nothing, as
    /// was once usual.
    pub fn refund_part(&self, id: &str) -> Option<i64> {
        let mut parts = self.requested.iter().chain(&self.issued);
        parts.find(|part| part.refund == id).map(|part| part.cents)
    }

    /// Whether it is a payment of `buyer` for `order`, among others.
    pub fn pays(&self, order: &str, buyer: &str) -> bool {
        self.buyer() == buyer && self.orders().contains(&order)
    }

    /// Whether Stripe is to collect just what `seen` says, or has collected it.
    fn same_amount(&self, seen: &payments::Payment) -> bool {
        let cents = signed_cents(self.field("processorAmount"));
        cents.is_some() && seen.amount == cents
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

    /// Whether `seen` was captured or cancelled for other money than was asked for
    /// (`isAboutOtherMoney`). A capture has to name its amount. A cancellation that names
    /// none is no different.
    pub fn other_money(&self, seen: &payments::Payment) -> bool {
        let compared = match seen.outcome {
            Outcome::Captured => true,
            Outcome::Cancelled => seen.amount.is_some_and(|cents| cents > 0),
            _ => false,
        };
        compared && !(self.same_amount(seen) && self.same_currency(seen))
    }

    /// Why a capture or a cancellation that Stripe reports cannot be recorded as this
    /// payment's (`amountMismatch`). Once a capture is recorded, what is returned of it has
    /// its own facts.
    pub fn amount_mismatch(&self, seen: &payments::Payment) -> Option<Reason> {
        let captured = seen.outcome == Outcome::Captured;
        if captured && !self.captured && seen.returned.is_some() {
            Some(CAPTURE_RETURNED)
        } else if self.other_money(seen) {
            Some(if captured {
                OTHER_CAPTURE
            } else {
                OTHER_CANCELLATION
            })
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
    /// a `mismatch` nor an `amount_mismatch`. A reason means that it still waits for its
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
    pub fn authorize(&mut self, status: &str, at: &str) -> Result<(), Reason> {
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
    pub fn capture(&mut self, status: &str, at: &str) -> Result<(), Reason> {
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
        let used = used
            .as_ref()
            .map_or(Some(0), |used| signed_cents(used.as_str()?));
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
    pub fn fail(&mut self, seen: &payments::Payment, at: &str) -> Result<(), Reason> {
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
    pub fn cancel(&mut self, at: &str) -> Result<(), Reason> {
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

    /// Whether the operation `key` of `provider`, with its kind and idempotency key, is
    /// the one that creates this payment (`withClaim`).
    pub fn created_by(&self, key: &str, provider: &str, kind: &str, idempotency_key: &str) -> bool {
        let branch = self.branch;
        branch.is_some_and(|branch| branch.operation() == kind)
            && self.field("operationKey") == key
            && self.field("processorName") == provider
            && self.field("wireKey") == idempotency_key
    }

    /// Whether `seen` is what Stripe made for this payment (`correlatedOutcome`, which does
    /// not look at the amount). A session can still be paid after a card was declined for it,
    /// so none counts as over.
    pub fn made(&self, seen: &payments::Payment) -> bool {
        let kind = self.branch.map(Branch::kind);
        let known = match seen.outcome {
            Outcome::Pending | Outcome::Authorized | Outcome::Captured => true,
            Outcome::Failed | Outcome::Cancelled => kind == Some(INTENT),
            Outcome::Unknown => false,
        };
        known
            && self.field("processorName") == STRIPE
            && kind == Some(seen.kind.as_str())
            && seen.payment_id.as_deref() == Some(self.id())
    }

    /// `AttachPaymentProviderSession` with what Stripe `made`.
    pub fn attach(&mut self, made: &payments::Payment, at: &str) -> Result<(), Reason> {
        let provider = json!({
            "processorPaymentKind": made.kind.as_str(),
            "processorPaymentReference": made.reference,
            "processorClientSecret": made.client_secret.as_ref().map(|hidden| &hidden.0),
            "processorRedirectUrl": made.redirect_url.as_ref().map(|hidden| &hidden.0),
            "processorStatus": made.status,
        });
        self.publish(object(provider), at)?;
        match made.outcome {
            Outcome::Captured => self.capture(&made.status, at),
            Outcome::Authorized => self.authorize(&made.status, at),
            Outcome::Failed => self.fail(made, at),
            Outcome::Cancelled => self.cancel(at),
            Outcome::Pending | Outcome::Unknown => Ok(()),
        }
    }

    /// `AttachPaymentProviderSession` for a payment that wallet credit covers
    /// (`localCapture`).
    pub fn attach_credit(&mut self, at: &str) -> Result<(), Reason> {
        const STATUS: &str = "balance-credit-captured";
        let provider = json!({
            "processorPaymentKind": BALANCE_CREDIT,
            "processorPaymentReference": format!("{BALANCE_CREDIT}:{}", self.id()),
            "processorClientSecret": null,
            "processorRedirectUrl": null,
            "processorStatus": STATUS,
        });
        self.publish(object(provider), at)?;
        self.capture(STATUS, at)
    }

    fn publish(&mut self, provider: Object, at: &str) -> Result<(), Reason> {
        if self.status != Status::ProviderPending {
            return Err(NOT_PENDING);
        }
        let mut attached = provider.clone();
        attached.insert("paymentId".into(), self.id().into());
        attached.insert("attachedAt".into(), at.into());
        let mut created = self.root.clone();
        created.retain(|field, _| !ATTEMPT.contains(&field.as_str()));
        created.extend(provider);
        self.decide(ATTACHED, attached)?;
        self.decide(CREATED, created)
    }

    /// `RejectPaymentProviderCreation`: Stripe declined the card, and kept only the
    /// payment intent `reference`. Without one, Stripe was never asked.
    pub fn reject(&mut self, reference: Option<&str>, at: &str) -> Result<(), Reason> {
        let proof = match reference {
            Some(_) => "provider-rejection",
            None => "local-preflight",
        };
        self.end(proof, reference, at)
    }

    /// The same for one that Stripe was sent, and refused as an invalid request that made no payment.
    pub fn reject_invalid(&mut self, at: &str) -> Result<(), Reason> {
        self.end("provider-rejection", None, at)
    }

    fn end(&mut self, proof: &str, reference: Option<&str>, at: &str) -> Result<(), Reason> {
        if self.status != Status::ProviderPending {
            return Err(NOT_PENDING);
        }
        let rejected = json!({
            "paymentId": self.id(),
            "proof": proof,
            "processorPaymentReference": reference,
            "rejectedAt": at,
        });
        self.decide(REJECTED, object(rejected))
    }

    /// Whether its creation was rejected, so that it never was a payment.
    pub fn rejected(&self) -> bool {
        self.failure.as_deref() == Some(CREATION_REJECTED) && !self.attached
    }

    /// What its wallet credit needs. It must not wait for Stripe's answer any more.
    pub fn credit(&self) -> Result<Credit, Reason> {
        let used = signed_cents(self.field("balanceCreditAmount")).ok_or(UNREADABLE)?;
        Ok(match self.status {
            _ if used == 0 => Credit::Unused,
            _ if self.rejected() => Credit::Release,
            _ if self.captured => Credit::Ended("payment-captured"),
            Status::PendingConfirmation => Credit::Expire,
            // Paying again cancels one that failed, and its credit came back when it failed.
            Status::Failed | Status::Cancelled if self.attached => {
                Credit::Ended(match self.failed {
                    true => "payment-failed",
                    false => "payment-cancelled",
                })
            }
            _ => Credit::Unclear,
        })
    }

    /// When Stripe was first asked for it, in milliseconds.
    pub fn asked_ms(&self) -> Option<i64> {
        ms(self.field("providerRequestedAt"))
    }

    /// Until when, in milliseconds, the request whose `replay::digest` this is may be
    /// sent to Stripe again. None when it is not the one that was sent, or may not be.
    ///
    /// One made for an evidence window has a key and a journal of that window's, which no
    /// job has.
    pub fn repeatable_until(&self, digest: &str) -> Option<i64> {
        let own = |field| text(&self.root, field);
        let same = self.status == Status::ProviderPending
            && self.branch.is_some_and(Branch::repeatable)
            && self.known("window").is_none()
            && own("wireKey").is_some_and(|key| own("idempotencyKey") == Some(key))
            && own("providerRequestDigest") == Some(digest);
        let until = self.asked_ms().filter(|_| same)? + RESENDING_MS;
        match self.known("journalDeadline") {
            None => Some(until),
            Some(deadline) => Some(until.min(ms(deadline.as_str()?)?)),
        }
    }

    /// The saved payment method it was to be paid with, as it was then.
    pub fn instrument(&self) -> Option<Instrument<'_>> {
        let saved = self.root.get("recipe")?.get("savedInstrument")?;
        let saved = saved.as_object()?;
        Some(Instrument {
            id: text(saved, "instrumentId").unwrap_or_default(),
            consent: text(saved, "consentId"),
            grant: text(saved, "agentGrantId"),
        })
    }

    /// The key Stripe knows its creation by.
    pub fn key(&self) -> &str {
        self.field("wireKey")
    }

    /// When it was recorded, as its fact says it.
    pub fn created_at(&self) -> &str {
        self.field("createdAt")
    }
}

/// A saved payment method, with the consent and the agent's grant it was used under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Instrument<'a> {
    pub id: &'a str,
    pub consent: Option<&'a str>,
    pub grant: Option<&'a str>,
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
