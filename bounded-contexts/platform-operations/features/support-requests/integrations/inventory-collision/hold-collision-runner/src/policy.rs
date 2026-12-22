//! `resolvePolicy(supportDeadlinePolicy)` at the current instant, over the
//! context's active policy document rows, read fresh in the fact's transaction.
//! Only the review hours of `seller-cannot-fulfill` are used here, but a value
//! with any flow the incumbent refuses is refused whole.
use serde_json::Value;

pub const POLICY_KEY: &str = "platform-operations.support-deadlines";

/// `listActivePolicyDocuments`' candidates in its order. Only the value and
/// the window are read.
pub const ACTIVE_SQL: &str =
    "SELECT value, effective_from, effective_until FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// The flow whose hours are used.
pub const FLOW: &str = "seller-cannot-fulfill";
/// Its hours in the compiled catalog, for when no document is in force.
pub const LAUNCH_REVIEW_HOURS: i64 = 12;

/// What the flow catalog fixes of a flow, in the catalog's order.
pub struct Flow {
    pub name: &'static str,
    /// Whether it has a seller-response phase.
    pub responds: bool,
    /// `postDeliveryOpenWindowDays`.
    pub window: Option<i32>,
}

const fn flow(name: &'static str, responds: bool, window: Option<i32>) -> Flow {
    Flow {
        name,
        responds,
        window,
    }
}

pub const FLOWS: [Flow; 12] = [
    flow("product-not-received", true, Some(30)),
    flow("product-not-as-described", true, Some(30)),
    flow("product-damaged", true, Some(30)),
    flow("wrong-product-received", true, Some(30)),
    flow("missing-products", true, Some(30)),
    flow("authenticity-concern", true, None),
    flow("return-request", true, Some(30)),
    flow("buyer-cancel-request", true, None),
    flow(FLOW, false, None),
    flow("refund-status", false, None),
    flow("shipping-label-or-tracking", false, None),
    flow("payment-problem", false, None),
];

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    /// The hours support has to review the case.
    Hours(i64),
    /// The incumbent throws, which quarantines the stream.
    Throw,
    /// A coercion this port does not reproduce; the group stalls.
    Unknown,
}

/// One active candidate: its value and `Date.parse` of each window bound,
/// `None` for a bound this port does not render.
pub struct Candidate {
    pub value: Value,
    pub from_ms: Option<i64>,
    pub until_ms: Option<Option<i64>>,
}

/// `pickEffectiveCandidate` then `decodeValue`, or the launch value when no
/// candidate covers `at_ms`.
pub fn resolve(candidates: &[Candidate], at_ms: i64) -> Outcome {
    for candidate in candidates {
        let (Some(from), Some(until)) = (candidate.from_ms, candidate.until_ms) else {
            return Outcome::Unknown;
        };
        if from <= at_ms && until.is_none_or(|until| at_ms < until) {
            return decode(&candidate.value).map_or_else(|refused| refused, Outcome::Hours);
        }
    }
    Outcome::Hours(LAUNCH_REVIEW_HOURS)
}

/// `decodeSupportDeadlinePolicyValue`: each flow in the catalog's order, the
/// first refusal deciding.
fn decode(raw: &Value) -> Result<i64, Outcome> {
    let mut used = Err(Outcome::Throw);
    for flow in &FLOWS {
        let Some(Value::Object(entry)) = raw.as_object().and_then(|raw| raw.get(flow.name)) else {
            return Err(Outcome::Throw);
        };
        let response = entry.get("sellerResponseHours");
        if flow.responds {
            hours(response)?;
        } else if response.is_some_and(|value| !value.is_null()) {
            return Err(Outcome::Throw);
        }
        let review = hours(entry.get("supportReviewHours"))?;
        // A document stored while the value still held the compiled window
        // keeps it, and it must be the catalog's.
        let compiled = |value: &Value| match flow.window {
            None => value.is_null(),
            Some(days) => value.as_f64() == Some(f64::from(days)),
        };
        if !entry.get("postDeliveryOpenWindowDays").is_none_or(compiled) {
            return Err(Outcome::Throw);
        }
        if flow.name == FLOW {
            used = Ok(review);
        }
    }
    used
}

/// `normalizeDeadlineHours`: a whole `Number(value)` from 4 to 336. `Number`
/// of a text or a list is not reproduced; of anything else that is no number it
/// is out of range.
fn hours(value: Option<&Value>) -> Result<i64, Outcome> {
    match value {
        Some(Value::String(_) | Value::Array(_)) => Err(Outcome::Unknown),
        Some(Value::Number(number)) => (4_i32..=336)
            .find(|hours| number.as_f64() == Some(f64::from(*hours)))
            .map(i64::from)
            .ok_or(Outcome::Throw),
        _ => Err(Outcome::Throw),
    }
}
