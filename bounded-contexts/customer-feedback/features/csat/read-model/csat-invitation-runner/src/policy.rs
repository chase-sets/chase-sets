//! `resolvePolicy(customerFeedbackRetentionPolicy)` at the current instant,
//! over the context's active policy document rows, read fresh in the group's
//! transaction. Only `structuralAuditDays` is used here.

use serde_json::Value;

pub const POLICY_KEY: &str = "customer-feedback.retention-schedule";

/// `listActivePolicyDocuments`' candidates in its order. Only the value and
/// the window are read.
pub const ACTIVE_SQL: &str = "SELECT value, effective_from, effective_until
       FROM platform_policy_documents
      WHERE policy_key = $1
        AND status = 'active'
      ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// `customerFeedbackRetentionPolicy.defaultValue.structuralAuditDays`.
pub const DEFAULT_STRUCTURAL_AUDIT_DAYS: i64 = 2_555;

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome<T> {
    Value(T),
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

/// `pickEffectiveCandidate` then `decodeValue`'s `structuralAuditDays`, or the
/// default when no candidate covers `at_ms`.
pub fn resolve(candidates: &[Candidate], at_ms: i64) -> Outcome<i64> {
    for candidate in candidates {
        let (Some(from), Some(until)) = (candidate.from_ms, candidate.until_ms) else {
            return Outcome::Unknown;
        };
        if from <= at_ms && until.is_none_or(|until| at_ms < until) {
            return decode(&candidate.value);
        }
    }
    Outcome::Value(DEFAULT_STRUCTURAL_AUDIT_DAYS)
}

/// `decodeRetentionPolicy`: an object whose seven fields are each an integer
/// from 1 through 10000, in its order, the first refusal deciding.
pub fn decode(raw: &Value) -> Outcome<i64> {
    let Value::Object(record) = raw else {
        return Outcome::Throw;
    };
    let mut structural = 0;
    for field in [
        "responseContentDays",
        "directIdentifiersDays",
        "invitationDiagnosticsDays",
        "operatorNotesDays",
        "deliveryArtifactDays",
        "exportArtifactHours",
        "structuralAuditDays",
    ] {
        match positive(record.get(field)) {
            Outcome::Value(value) => structural = value,
            Outcome::Throw => return Outcome::Throw,
            Outcome::Unknown => return Outcome::Unknown,
        }
    }
    Outcome::Value(structural)
}

/// `positiveInteger`: `Number(value)` must be an integer from 1 through
/// 10000. `Number` of a string or an array is not reproduced.
fn positive(value: Option<&Value>) -> Outcome<i64> {
    let number = match value {
        None => return Outcome::Throw,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(n) => n,
            None => return Outcome::Unknown,
        },
        Some(Value::Object(_)) => return Outcome::Throw,
        Some(Value::String(_) | Value::Array(_)) => return Outcome::Unknown,
    };
    if number.is_finite() && number.fract() == 0.0 && (1.0..=10_000.0).contains(&number) {
        Outcome::Value(number as i64)
    } else {
        Outcome::Throw
    }
}

/// `new Date(nowMs - days * 24 * 60 * 60 * 1000).toISOString()`'s instant.
pub fn cutoff_ms(now_ms: i64, days: i64) -> i64 {
    now_ms - days * 24 * 60 * 60 * 1_000
}
