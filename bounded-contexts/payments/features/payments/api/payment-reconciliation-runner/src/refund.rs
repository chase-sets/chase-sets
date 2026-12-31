//! A refund of a payment (`evolveRefund`, `RecordRefundFailure`), and what asking Stripe for
//! it came to (`refund-effect-retry.ts`).
use crate::{Event, Object, Reason, reason::*, text};
use chase_sets_projection_runner::Fact;
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use chase_sets_stripe::{
    Error,
    refunds::{NotMade, Refusal},
};
use serde_json::{Value, json};

pub const REQUESTED: &str = "payments.refund-requested";
pub const ISSUED: &str = "payments.refund-issued";
pub const FAILED: &str = "payments.refund-failed";

/// How long a key that was sent to Stripe may be sent again. Stripe keeps one for at least a
/// day, and past that it would make a second refund (`REFUND_RESUBMISSION_WINDOW_MS`).
pub const WINDOW_MS: i64 = 23 * 60 * 60 * 1000;

/// What was recorded of it last.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Standing {
    /// Nobody has recorded what Stripe made of it.
    Requested,
    Issued,
    Failed,
}

/// A refund as its facts leave it (`RefundState`).
#[derive(Debug, Clone, PartialEq)]
pub struct Refund {
    root: Object,
    pub standing: Standing,
    reference: Option<String>,
    failure: Option<String>,
}

/// What Stripe is to be asked for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wanted<'a> {
    pub orders: Vec<&'a str>,
    pub amount: &'a str,
    /// The same in minor units, wallet credit included.
    pub cents: i64,
    pub reason: &'a str,
}

pub fn stream(refund: &str) -> String {
    format!("payments.refund-{refund}")
}

/// The refund `id` of `payment`. A reason when it is not that payment's, or was never asked
/// for.
pub fn read(history: &[Fact], id: &str, payment: &str) -> Result<Refund, Reason> {
    let mut refund: Option<Refund> = None;
    for fact in history {
        let data = fact.payload.as_object().ok_or(OTHER_REFUND)?;
        let given = |field| text(data, field).map(str::to_owned);
        match (fact.kind.as_str(), &mut refund) {
            (REQUESTED, refund @ None) => {
                *refund = Some(Refund {
                    root: data.clone(),
                    standing: Standing::Requested,
                    reference: None,
                    failure: None,
                });
            }
            (ISSUED, Some(refund)) => {
                refund.standing = Standing::Issued;
                refund.reference = given("processorRefundReference");
                refund.failure = None;
            }
            (FAILED, Some(refund)) => {
                refund.standing = Standing::Failed;
                refund.failure = given("failureMessage");
            }
            _ => return Err(OTHER_REFUND),
        }
    }
    let own = |refund: &Refund| {
        text(&refund.root, "refundId") == Some(id)
            && text(&refund.root, "paymentId") == Some(payment)
    };
    refund.filter(own).ok_or(OTHER_REFUND)
}

impl Refund {
    /// A reason when it does not say what to ask for.
    pub fn wanted(&self) -> Result<Wanted<'_>, Reason> {
        let orders = self.root.get("orderIds").and_then(Value::as_array);
        let orders: Option<Vec<&str>> =
            orders.and_then(|orders| orders.iter().map(Value::as_str).collect());
        let orders = orders.filter(|orders| orders.first().is_some_and(|order| !order.is_empty()));
        // A refund is always made in the payment's own currency, whatever this says.
        let dollars = text(&self.root, "currencyCode") == Some("usd");
        let amount = text(&self.root, "amount").filter(|_| dollars);
        let cents = amount.and_then(signed_cents).filter(|cents| *cents > 0);
        match (orders, amount, cents, text(&self.root, "reason")) {
            (Some(orders), Some(amount), Some(cents), Some(reason)) => Ok(Wanted {
                orders,
                amount,
                cents,
                reason,
            }),
            _ => Err(NO_REFUND),
        }
    }

    /// What Stripe calls it, once it is issued.
    pub fn reference(&self) -> Option<&str> {
        self.reference.as_deref()
    }

    /// Why it failed.
    pub fn failure(&self) -> Option<&str> {
        self.failure.as_deref()
    }

    /// `RecordRefundFailure`, in Stripe's `word` for its status. None when it is recorded as
    /// failed already.
    pub fn fail(
        &self,
        word: &str,
        code: Option<&str>,
        message: &str,
        at: &str,
    ) -> Result<Option<Event>, Reason> {
        match self.standing {
            Standing::Requested => {}
            Standing::Issued => return Err(REFUND_ISSUED),
            Standing::Failed => return Ok(None),
        }
        let mut fact = Object::new();
        for field in [
            "refundId",
            "paymentId",
            "orderIds",
            "amount",
            "currencyCode",
            "reason",
            "processorName",
            "causation",
        ] {
            if let Some(value) = self.root.get(field).filter(|value| !value.is_null()) {
                fact.insert(field.into(), value.clone());
            }
        }
        fact.insert("processorStatus".into(), word.into());
        fact.insert("failureCode".into(), json!(code));
        fact.insert("failureMessage".into(), message.into());
        fact.insert("failedAt".into(), at.into());
        Ok(Some((FAILED, Value::Object(fact))))
    }
}

/// When the key that Stripe is sent was first recorded, in milliseconds: with the operation,
/// or when an operator resumed the refund under a new one (`idempotencyKeyRecordedAt`).
pub fn keyed_ms(operation: &str, key: &str, created_ms: i64) -> i64 {
    let resumed = key
        .strip_prefix(operation)
        .and_then(|rest| rest.strip_prefix(":resumed:"));
    resumed
        .and_then(|resumed| resumed.parse().ok())
        .unwrap_or(created_ms)
}

/// The reason a refund carries to Stripe: nothing in it is a person's own words
/// (`processorRefundReason`).
pub fn told_reason(reason: &str) -> String {
    const FIXED: [&str; 2] = [
        "platform-coverage remedy refund released.",
        "return refund released after inspection window.",
    ];
    let support = reason
        .strip_prefix("Support ")
        .and_then(|rest| rest.split_once(": "))
        .filter(|(request, _)| of_id(request));
    if let Some((request, words)) = support {
        return if FIXED.contains(&words) {
            reason.to_owned()
        } else {
            format!("Support {request}")
        };
    }
    let cancelled = reason
        .strip_prefix("Self-service purchase cancellation for order ")
        .and_then(|rest| rest.strip_suffix('.'));
    match cancelled.is_some_and(of_id) {
        true => reason.to_owned(),
        false => "Refund".to_owned(),
    }
}

/// `[A-Za-z0-9_-]{1,80}`.
fn of_id(id: &str) -> bool {
    let of = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    (1..=80).contains(&id.len()) && id.bytes().all(of)
}

/// Stripe's own code, when what it gave is one (`processorMachineCode`). Whatever else it
/// says is never recorded.
pub fn machine_code(code: Option<&str>) -> Option<&str> {
    let of = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_';
    code.filter(|code| {
        code.len() <= 64
            && code.starts_with(|first: char| first.is_ascii_lowercase())
            && code.bytes().all(of)
    })
}

/// Why asking for a refund did not end in one (`refundSubmissionFailure`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Unmade {
    /// None when nothing says what became of the request.
    pub refusal: Option<Refusal>,
    /// Stripe's own code.
    pub processor: Option<String>,
}

impl From<Error> for Unmade {
    /// Of a question that had to be answered before the refund could be asked for.
    fn from(error: Error) -> Self {
        let refusal = match error {
            Error::Unreachable | Error::Unreadable => None,
            Error::Refused(401 | 403) => Some(Refusal::Access),
            Error::Refused(429 | 500..) => Some(Refusal::Unavailable),
            Error::Refused(_) => Some(Refusal::Other),
        };
        Self {
            refusal,
            processor: None,
        }
    }
}

impl From<NotMade> for Unmade {
    fn from(not_made: NotMade) -> Self {
        let rejection = match not_made {
            NotMade::Unsure(error) => return error.into(),
            NotMade::Rejected(rejection) => rejection,
        };
        let code = match rejection.refusal {
            Refusal::KeyConflict => None,
            _ => machine_code(rejection.code.as_deref()),
        };
        Self {
            refusal: Some(rejection.refusal),
            processor: code.map(str::to_owned),
        }
    }
}

impl Unmade {
    /// `RefundSubmissionFailureCode`, and what is said of it.
    fn said(&self) -> (&'static str, &'static str) {
        match self.refusal {
            None => (
                "request-failed",
                "The request to the payment processor did not complete",
            ),
            Some(Refusal::KeyConflict) => (
                "processor-key-conflict",
                "The payment processor holds the request key for a different request",
            ),
            Some(Refusal::Final) => (
                "processor-refused",
                "The payment processor refused this refund",
            ),
            Some(Refusal::Access) => (
                "processor-access",
                "The payment processor did not accept our access to it",
            ),
            Some(Refusal::Balance) => (
                "processor-balance",
                "The balance at the payment processor could not cover the refund",
            ),
            Some(Refusal::Unavailable) => (
                "processor-unavailable",
                "The payment processor could not take the request",
            ),
            Some(Refusal::Other) => (
                "processor-rejected",
                "The payment processor rejected the request",
            ),
        }
    }

    pub fn code(&self) -> &'static str {
        self.said().0
    }

    pub fn message(&self) -> String {
        let (code, words) = self.said();
        match &self.processor {
            Some(own) => format!("{words} ({code}, processor code {own})."),
            None => format!("{words} ({code})."),
        }
    }
}

/// Why a refund that Stripe refused is parked for an operator.
pub fn refused(id: &str, recorded: Option<&str>) -> String {
    let recorded = recorded.unwrap_or("no reason was recorded.");
    format!("Refund {id} was refused by the payment processor and needs manual review: {recorded}")
}

/// Why one is parked whose key Stripe may no longer know.
pub fn unresolved(id: &str) -> String {
    format!(
        "Refund {id} is unresolved beyond the safe processor retry window and needs manual review."
    )
}

/// Why one is parked whose key Stripe holds for another request (`keyConflictParkReason`).
pub fn conflicting(id: &str) -> String {
    format!(
        "Refund {id} could not be submitted because the payment processor holds its request key for a different request. It needs manual review."
    )
}

/// Why one is parked that Stripe made and then failed or cancelled
/// (`refundFailedAtProcessorReason`).
pub fn undone(id: &str, outcome: &str, code: Option<&str>, is_issued: bool) -> String {
    let code = code.map_or(String::new(), |code| format!(" ({code})"));
    let before = match is_issued {
        true => "was recorded as issued and the payment processor then",
        false => "was accepted by the payment processor, which then",
    };
    format!(
        "Refund {id} {before} {outcome} it{code}. It did not reach the buyer and needs manual review."
    )
}
