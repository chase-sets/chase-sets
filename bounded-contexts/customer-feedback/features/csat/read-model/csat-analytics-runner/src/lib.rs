//! The leased Customer Feedback CSAT analytics projection replay pass, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored
//! invitation or submission fact becomes the incumbent
//! `buildCsatAnalyticsProjectionHandlers`' upsert of its
//! `csatAnalyticsFactPatch`, with node-postgres's binds over the passthrough
//! payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "customer-feedback.customer-feedback-csat-analytics-projection";
pub const PROJECTION: &str = "customer-feedback-csat-analytics-projection";
pub const CHECKPOINT: &str = "customer-feedback-csat-analytics-projection:customer-feedback:v1";
pub const LEASE: &str =
    "projection-group:customer-feedback.customer-feedback-csat-analytics-projection";
pub const DISMISSED: &str = "customer-feedback.invitation.dismissed";
pub const ELIGIBLE: &str = "customer-feedback.invitation.eligible";
pub const EXPIRED: &str = "customer-feedback.invitation.expired";
pub const ISSUED: &str = "customer-feedback.invitation.issued";
pub const PRESENTED: &str = "customer-feedback.invitation.presented";
pub const SUBMITTED: &str = "customer-feedback.survey.submitted";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 6] = [DISMISSED, ELIGIBLE, EXPIRED, ISSUED, PRESENTED, SUBMITTED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["customer-feedback."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["customer_feedback_csat_analytics_facts"];
pub const TRUNCATE: &str = "TRUNCATE TABLE customer_feedback_csat_analytics_facts";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "customer-feedback",
    target: "customer-feedback",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "customer feedback csat analytics mutation rejected",
    interrupted: "customer feedback csat analytics transaction interrupted",
};

/// The incumbent's upsert, with its `columns` and placeholders rendered as
/// the template renders them.
pub const UPSERT_SQL: &str = r#"INSERT INTO customer_feedback_csat_analytics_facts (invitation_id, survey_kind, survey_version, question_version, outcome_code, customer_role, sampling_cohort, eligible_at, issued_at, presented_at, dismissed_at, expired_at, submitted_at, rating, last_global_position, last_event_recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (invitation_id) DO UPDATE
       SET survey_kind = COALESCE(customer_feedback_csat_analytics_facts.survey_kind, EXCLUDED.survey_kind),
           survey_version = COALESCE(customer_feedback_csat_analytics_facts.survey_version, EXCLUDED.survey_version),
           question_version = COALESCE(customer_feedback_csat_analytics_facts.question_version, EXCLUDED.question_version),
           outcome_code = COALESCE(customer_feedback_csat_analytics_facts.outcome_code, EXCLUDED.outcome_code),
           customer_role = COALESCE(customer_feedback_csat_analytics_facts.customer_role, EXCLUDED.customer_role),
           sampling_cohort = COALESCE(customer_feedback_csat_analytics_facts.sampling_cohort, EXCLUDED.sampling_cohort),
           eligible_at = COALESCE(customer_feedback_csat_analytics_facts.eligible_at, EXCLUDED.eligible_at),
           issued_at = COALESCE(customer_feedback_csat_analytics_facts.issued_at, EXCLUDED.issued_at),
           presented_at = COALESCE(customer_feedback_csat_analytics_facts.presented_at, EXCLUDED.presented_at),
           dismissed_at = COALESCE(customer_feedback_csat_analytics_facts.dismissed_at, EXCLUDED.dismissed_at),
           expired_at = COALESCE(customer_feedback_csat_analytics_facts.expired_at, EXCLUDED.expired_at),
           submitted_at = COALESCE(customer_feedback_csat_analytics_facts.submitted_at, EXCLUDED.submitted_at),
           rating = COALESCE(customer_feedback_csat_analytics_facts.rating, EXCLUDED.rating),
           last_global_position = GREATEST(customer_feedback_csat_analytics_facts.last_global_position, EXCLUDED.last_global_position),
           last_event_recorded_at = GREATEST(customer_feedback_csat_analytics_facts.last_event_recorded_at, EXCLUDED.last_event_recorded_at),
           updated_at = now()"#;
pub const PLACEHOLDERS: usize = 16;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws (a `TypeError` reading a member of a
    /// missing or null `provenance` or `samplingDecision`), so the stream is
    /// quarantined on both sides.
    Poison,
    /// A bind that is an array, which node-postgres sends as a PostgreSQL
    /// array literal. This port does not build those; the group stalls.
    ArrayBind(&'static str),
    /// A bind that is an object, which node-postgres sends as its
    /// `JSON.stringify` text in JavaScript's member order. The group stalls.
    ObjectBind(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// A plain property read: an object's own member, `undefined` on any other
/// value that is not nullish (none of the names read here is inherited by a
/// primitive or an array), and the `TypeError` JavaScript throws on
/// `undefined` or `null`.
fn read<'a>(value: Option<&'a Value>, key: &str) -> Result<Option<&'a Value>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Object(map)) => Ok(map.get(key)),
        Some(_) => Ok(None),
    }
}

/// An optional-chained read, `value?.key`: `undefined` on a nullish value.
fn chained<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    match value {
        Some(Value::Object(map)) => map.get(key),
        _ => None,
    }
}

/// `csatAnalyticsFactPatch`'s members for a fact, all read before
/// node-postgres sees a bind, so a throw quarantines ahead of any refused
/// bind.
struct Patch<'a> {
    invitation: Option<&'a Value>,
    survey: Option<&'a Value>,
    outcome: Option<&'a Value>,
    role: Option<&'a Value>,
    cohort: Option<&'a Value>,
    times: [Option<&'a Value>; 6],
    rating: Option<&'a Value>,
}

/// The incumbent's statement for a handled fact, `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |key: &str| data.get(key);
    let mut patch = Patch {
        invitation: get("invitationId"),
        survey: None,
        outcome: None,
        role: None,
        cohort: None,
        times: [None; 6],
        rating: None,
    };
    // The times in column order: eligible, issued, presented, dismissed,
    // expired, submitted.
    match row.kind.as_str() {
        ELIGIBLE => {
            let provenance = get("provenance");
            patch.survey = get("surveyVersion");
            patch.outcome = read(provenance, "outcomeCode")?;
            patch.role = get("subjectKind");
            patch.cohort = read(provenance, "samplingCohortKey")?;
            patch.times[0] = get("eligibleAt");
        }
        ISSUED => {
            patch.survey = get("surveyVersion");
            patch.outcome = read(get("provenance"), "outcomeCode")?;
            patch.role = get("subjectKind");
            patch.cohort = read(get("samplingDecision"), "cohortKey")?;
            patch.times[1] = get("issuedAt");
        }
        PRESENTED => patch.times[2] = get("presentedAt"),
        DISMISSED => patch.times[3] = get("dismissedAt"),
        EXPIRED => patch.times[4] = get("expiredAt"),
        _ => {
            patch.survey = get("surveyVersion");
            patch.times[5] = get("submittedAt");
            patch.rating = get("rating");
        }
    }
    const TIMES: [&str; 6] = [
        "eligibleAt",
        "issuedAt",
        "presentedAt",
        "dismissedAt",
        "expiredAt",
        "submittedAt",
    ];
    let mut values = Vec::with_capacity(PLACEHOLDERS);
    values.push(bind(patch.invitation, "invitationId")?);
    // `surveyVersion?.surveyKind ?? null` and its siblings.
    for key in ["surveyKind", "surveyVersion", "questionVersion"] {
        values.push(bind(chained(patch.survey, key), "surveyVersion")?);
    }
    values.push(bind(patch.outcome, "outcomeCode")?);
    values.push(bind(patch.role, "customerRole")?);
    values.push(bind(patch.cohort, "samplingCohort")?);
    for (time, name) in patch.times.into_iter().zip(TIMES) {
        values.push(bind(time, name)?);
    }
    values.push(bind(patch.rating, "rating")?);
    values.push(Some(row.position.to_string()));
    values.push(Some(row.recorded_at.clone()));
    Ok(Some(Statement {
        sql: UPSERT_SQL,
        values,
    }))
}
