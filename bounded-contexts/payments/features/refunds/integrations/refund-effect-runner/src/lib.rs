//! The two groups that decide a refund from another context's facts, and the job that takes
//! up the decisions that had to wait: a cancelled order's refund, a support request's refund,
//! and `payments.refund-decisions`. They reserve a refund and never ask Stripe for one;
//! `payments.reconciliation` does. See the README for what this does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
pub use chase_sets_settlement_fulfillment_source_runner::{Statement, Stop, bind};
use chase_sets_settlement_fulfillment_source_runner::{text as rendered, wallet};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod amounts;
pub mod payment;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod refund;
pub mod release;
#[cfg(test)]
mod tests;

pub const CANCELLATION_PROJECTION: &str = "payments-order-cancellation-refund-effect";
pub const CANCELLATION_LEASE: &str =
    "projection-group:payments.payments-order-cancellation-refund-effect";
pub const CANCELLED_SUBSCRIPTION: &str = "payments.order-cancellation-refund-effect";
pub const CAPTURED_SUBSCRIPTION: &str = "payments.payment-capture-cancellation-refund-effect";
pub const SUPPORT_PROJECTION: &str = "payments-support-refund-effect";
pub const SUPPORT_LEASE: &str = "projection-group:payments.payments-support-refund-effect";
pub const SUPPORT_SUBSCRIPTION: &str = "payments.support-refund-effect";

pub const CANCELLED: &str = "ordering.order.cancelled";
pub const CAPTURED: &str = "payments.payment-captured";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const RETURN_DELIVERED: &str = "support.support-request.return-delivered";
pub const RETURN_DISPUTED: &str = "support.support-request.return-condition-disputed";
pub const RETURN_DECIDED: &str = "support.support-request.return-decided";
pub const RETURN_RELEASED: &str = "support.support-request.return-refund-released";
pub const REMEDY_RELEASED: &str = "support.support-request.refund-released.v1";
pub const LABEL_REQUESTED: &str = "fulfillment.return-shipment.requested.v2";
pub const LABEL_READY: &str = "fulfillment.return-shipment.label-ready.v1";
pub const LABEL_VOIDED: &str = "fulfillment.return-shipment.label-voided.v1";

/// Each group's `ownedTables`. Both resets are replay-only, so the rows stay.
pub const CANCELLATION_TABLES: &[&str] = &["payments_order_cancellation_refund_effects"];
pub const SUPPORT_TABLES: &[&str] = &[
    "payments_support_refund_effects",
    "payments_return_label_sources",
];

/// Each subscription's manifest `order`.
pub const CANCELLED_ORDER: u32 = 20;
pub const CAPTURED_ORDER: u32 = 21;
pub const REQUESTS_ORDER: u32 = 70;
pub const LABELS_ORDER: u32 = 71;

const fn replay(
    (projection, lease): (&'static str, &'static str),
    subscription: &'static str,
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection,
        source,
        target: "payments",
        version: 1,
        revision: 1,
        checkpoint,
        lease,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "refund effect mutation rejected",
        interrupted: "refund effect transaction interrupted",
    }
}

const CANCELLATION: (&str, &str) = (CANCELLATION_PROJECTION, CANCELLATION_LEASE);
const SUPPORT: (&str, &str) = (SUPPORT_PROJECTION, SUPPORT_LEASE);
/// Ordering's cancellations.
pub const CANCELLED_REPLAY: Replay = replay(
    CANCELLATION,
    CANCELLED_SUBSCRIPTION,
    "ordering",
    "payments-order-cancellation-refund-effect:ordering:v1",
    &[CANCELLED],
);
/// Payments' own captures, which find an order that was cancelled before it was paid.
pub const CAPTURED_REPLAY: Replay = replay(
    CANCELLATION,
    CAPTURED_SUBSCRIPTION,
    "payments",
    "payments-order-cancellation-refund-effect:payments:v1",
    &[CAPTURED],
);
/// What Support decided of its requests.
pub const REQUESTS_REPLAY: Replay = replay(
    SUPPORT,
    SUPPORT_SUBSCRIPTION,
    "platform-operations",
    "payments-support-refund-effect:platform-operations:v1",
    &[
        RESOLVED,
        RETURN_DELIVERED,
        RETURN_DISPUTED,
        RETURN_DECIDED,
        RETURN_RELEASED,
        REMEDY_RELEASED,
    ],
);
/// What a return label costs the buyer.
pub const LABELS_REPLAY: Replay = replay(
    SUPPORT,
    SUPPORT_SUBSCRIPTION,
    "fulfillment",
    "payments-support-refund-effect:fulfillment:v1",
    &[LABEL_REQUESTED, LABEL_READY, LABEL_VOIDED],
);

pub type Data = Map<String, Value>;
/// A fact a command decided.
pub type Event = (&'static str, Value);

/// Why a command decides nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `PaymentsDomainError`, in its words.
    Rule(String),
    /// `PAYMENT_DISPUTE_OPEN`: the bank has not decided a dispute of the payment.
    DisputeOpen,
    /// `PAYMENT_DISPUTE_LOST`: the bank gave the money back in a dispute.
    DisputeLost,
    /// Any other throw, or what this port does not read.
    Stop(Stop),
}

impl From<Stop> for Refusal {
    fn from(stop: Stop) -> Self {
        Self::Stop(stop)
    }
}

/// `assert`.
fn rule(holds: bool, words: &str) -> Result<(), Refusal> {
    match holds {
        true => Ok(()),
        false => Err(Refusal::Rule(words.to_owned())),
    }
}

pub fn data(fact: &Fact) -> Result<&Data, Stop> {
    fact.payload.as_object().ok_or(Stop::Data)
}

/// A member its context always writes as text.
pub fn text<'a>(data: &'a Data, field: &str) -> Result<&'a str, Stop> {
    data.get(field).and_then(Value::as_str).ok_or(Stop::Data)
}

/// One it writes as text or null.
pub fn optional<'a>(data: &'a Data, field: &str) -> Result<Option<&'a str>, Stop> {
    match data.get(field) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text)),
        Some(_) => Err(Stop::Data),
    }
}

/// A list of text, or none.
pub fn texts(value: Option<&Value>) -> Result<Vec<String>, Stop> {
    let Some(value) = value.filter(|value| !value.is_null()) else {
        return Ok(Vec::new());
    };
    let items = value.as_array().ok_or(Stop::Data)?;
    let text = |item: &Value| item.as_str().map(str::to_owned).ok_or(Stop::Data);
    items.iter().map(text).collect()
}

/// `${value}` of a payload member.
pub fn written(value: Option<&Value>) -> Result<String, Stop> {
    rendered(value)
}

/// `moneyToCents`, which throws where this is None.
pub fn cents(text: &str) -> Option<i64> {
    let text = js::trim(text);
    wallet::signed_cents(text).filter(|_| !text.starts_with('-'))
}

/// `centsToMoneyAmount`.
pub fn money(cents: i64) -> Result<String, Stop> {
    wallet::amount(cents)
}

/// `refundIdForCancelledOrder`.
pub fn cancelled_refund(order: &str) -> Result<String, Stop> {
    let id = required(order)?;
    Ok(format!(
        "rfd_cancelled_{}",
        id.strip_prefix("ord_").unwrap_or(id)
    ))
}

/// `refundIdForSupportRequest`.
pub fn support_refund(request: &str) -> Result<String, Stop> {
    let id = required(request)?;
    Ok(format!(
        "rfd_support_{}",
        id.strip_prefix("sup_").unwrap_or(id)
    ))
}

/// `refundIdForRemedy`.
pub fn remedy_refund(remedy: &str) -> Result<String, Stop> {
    let id = required(remedy)?;
    Ok(format!("rfd_{}", id.strip_prefix("rmd_").unwrap_or(id)))
}

/// The record of a remedy whose refund was not made (`recordRemedyRefundNotMade`).
pub fn remedy_run(remedy: &str) -> String {
    let id = remedy.strip_prefix("rmd_").unwrap_or(remedy);
    format!("rec_remedy_{id}")
}

/// `createPaymentsSupportRefundEffectId`.
pub fn support_effect(request: &str) -> String {
    format!("sre_{}", request.strip_prefix("sup_").unwrap_or(request))
}

/// `requiredText`: a throw that is not a domain rule.
fn required(id: &str) -> Result<&str, Stop> {
    Some(js::trim(id))
        .filter(|id| !id.is_empty())
        .ok_or(Stop::Poison)
}
