//! The leased Customer Feedback case attention projection replay pass, its
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored case or
//! attention fact becomes the statement of the incumbent
//! `buildFeedbackAttentionProjectionHandlers`, if it writes one, with
//! node-postgres's binds over the passthrough payload. See the README for
//! what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js, time};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod digest;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "customer-feedback.customer-feedback-case-attention-projection";
pub const PROJECTION: &str = "customer-feedback-case-attention-projection";
pub const CHECKPOINT: &str = "customer-feedback-case-attention-projection:customer-feedback:v1";
pub const LEASE: &str =
    "projection-group:customer-feedback.customer-feedback-case-attention-projection";
pub const DIGEST_DELIVERY_OUTCOME_RECORDED: &str =
    "customer-feedback.attention.digest-delivery-outcome-recorded";
pub const DIGEST_REQUESTED: &str = "customer-feedback.attention.digest-requested";
pub const ASSIGNED: &str = "customer-feedback.case.assigned";
pub const ATTENTION_DELIVERY_OUTCOME_RECORDED: &str =
    "customer-feedback.case.attention-delivery-outcome-recorded";
pub const ATTENTION_REQUESTED: &str = "customer-feedback.case.attention-requested";
pub const CLOSED: &str = "customer-feedback.case.closed";
pub const DISPOSITION_SET: &str = "customer-feedback.case.disposition-set";
pub const DUE_DATE_SET: &str = "customer-feedback.case.due-date-set";
pub const FOLLOW_UP_CONSENT_WITHDRAWN: &str = "customer-feedback.case.follow-up-consent-withdrawn";
pub const FOLLOW_UP_DELIVERY_OUTCOME_RECORDED: &str =
    "customer-feedback.case.follow-up-delivery-outcome-recorded";
pub const FOLLOW_UP_OUTCOME_RECORDED: &str = "customer-feedback.case.follow-up-outcome-recorded";
pub const FOLLOW_UP_REQUESTED: &str = "customer-feedback.case.follow-up-requested";
pub const FOLLOW_UP_SENT: &str = "customer-feedback.case.follow-up-sent";
pub const OPENED: &str = "customer-feedback.case.opened";
pub const PRIORITY_SET: &str = "customer-feedback.case.priority-set";
pub const REOPENED: &str = "customer-feedback.case.reopened";
pub const RESPONSE_REDACTED: &str = "customer-feedback.case.response-redacted";
pub const TRIAGED: &str = "customer-feedback.case.triaged";
pub const UNASSIGNED: &str = "customer-feedback.case.unassigned";
pub const WORK_ITEM_LINKED: &str = "customer-feedback.case.work-item-linked";
pub const WORK_ITEM_UNLINKED: &str = "customer-feedback.case.work-item-unlinked";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 21] = [
    DIGEST_DELIVERY_OUTCOME_RECORDED,
    DIGEST_REQUESTED,
    ASSIGNED,
    ATTENTION_DELIVERY_OUTCOME_RECORDED,
    ATTENTION_REQUESTED,
    CLOSED,
    DISPOSITION_SET,
    DUE_DATE_SET,
    FOLLOW_UP_CONSENT_WITHDRAWN,
    FOLLOW_UP_DELIVERY_OUTCOME_RECORDED,
    FOLLOW_UP_OUTCOME_RECORDED,
    FOLLOW_UP_REQUESTED,
    FOLLOW_UP_SENT,
    OPENED,
    PRIORITY_SET,
    REOPENED,
    RESPONSE_REDACTED,
    TRIAGED,
    UNASSIGNED,
    WORK_ITEM_LINKED,
    WORK_ITEM_UNLINKED,
];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["customer-feedback."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &[
    "customer_feedback_case_attention",
    "customer_feedback_attention_digest_runs",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE customer_feedback_case_attention, customer_feedback_attention_digest_runs";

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
    rejected: "customer feedback case attention mutation rejected",
    interrupted: "customer feedback case attention transaction interrupted",
};

pub const ATTENTION_REQUESTED_SQL: &str = r#"INSERT INTO customer_feedback_case_attention (
           attention_id, case_id, state, reason, rule_version, rating, priority, owner_id,
           opened_at, triaged_at, due_at, triage_due_at, closed_at, delivery_status,
           created_at, updated_at, last_stream_version
         ) VALUES ($1, $2, 'active', $3, $4, $5, $6, $7, $8, NULL, $9, $10, NULL, $11, $8, $12, $13)
         ON CONFLICT (attention_id) DO UPDATE
         SET state = 'active', reason = EXCLUDED.reason, rule_version = EXCLUDED.rule_version,
             rating = EXCLUDED.rating, priority = EXCLUDED.priority, owner_id = EXCLUDED.owner_id,
             due_at = EXCLUDED.due_at, closed_at = NULL, updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE customer_feedback_case_attention.last_stream_version < EXCLUDED.last_stream_version"#;

/// The incumbent's `update`: the assignments, then the fact's time and
/// version at the next two placeholders, under the version guard.
macro_rules! update {
    ($assignments:expr, $time:literal, $version:literal) => {
        concat!(
            "UPDATE customer_feedback_case_attention\n     SET ",
            $assignments,
            ", updated_at = $",
            $time,
            ", last_stream_version = $",
            $version,
            "\n     WHERE case_id = $1 AND last_stream_version < $",
            $version
        )
    };
}

pub const ASSIGNED_SQL: &str = update!("owner_id = $2", "3", "4");
pub const UNASSIGNED_SQL: &str = update!("owner_id = NULL", "2", "3");
pub const PRIORITY_SET_SQL: &str = update!("priority = $2", "3", "4");
pub const DUE_DATE_SET_SQL: &str = update!("due_at = $2", "3", "4");
pub const TRIAGED_SQL: &str = update!("triaged_at = $2", "3", "4");
pub const CLOSED_SQL: &str = update!("state = 'resolved', closed_at = $2", "3", "4");
pub const REOPENED_SQL: &str = update!("closed_at = NULL", "2", "3");

pub const ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL: &str = r#"UPDATE customer_feedback_case_attention
         SET delivery_status = $2, delivery_reference = $3, delivery_reported_at = $4,
             updated_at = $4, last_stream_version = $5
         WHERE attention_id = $1 AND last_stream_version < $5"#;

pub const DIGEST_REQUESTED_SQL: &str = r#"INSERT INTO customer_feedback_attention_digest_runs (
           digest_id, window_start, window_end, group_key, recipient_user_id, item_count,
           capped, status, delivery_reference, requested_at, reported_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, $9, NULL, $9)
         ON CONFLICT (digest_id) DO NOTHING"#;

pub const DIGEST_DELIVERY_OUTCOME_RECORDED_SQL: &str = r#"UPDATE customer_feedback_attention_digest_runs
         SET status = $2, delivery_reference = $3, reported_at = $4, updated_at = $4
         WHERE digest_id = $1"#;

/// Every statement this port runs, with its placeholder count.
pub const STATEMENTS: [(&str, usize); 11] = [
    (ATTENTION_REQUESTED_SQL, 13),
    (ASSIGNED_SQL, 4),
    (UNASSIGNED_SQL, 3),
    (PRIORITY_SET_SQL, 4),
    (DUE_DATE_SET_SQL, 4),
    (TRIAGED_SQL, 4),
    (CLOSED_SQL, 4),
    (REOPENED_SQL, 3),
    (ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL, 5),
    (DIGEST_REQUESTED_SQL, 9),
    (DIGEST_DELIVERY_OUTCOME_RECORDED_SQL, 4),
];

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
    /// The incumbent handler throws (a `TypeError` reading `length` of a
    /// missing or null `items`, or the `RangeError` of an invalid triage due
    /// time), so the stream is quarantined on both sides.
    Poison,
    /// A bind that is an array, which node-postgres sends as a PostgreSQL
    /// array literal. This port does not build those; the group stalls.
    ArrayBind(&'static str),
    /// A bind that is an object, which node-postgres sends as its
    /// `JSON.stringify` text in JavaScript's member order. The group stalls.
    ObjectBind(&'static str),
    /// An `actedAt` that is not one of the time forms this port evaluates, or
    /// a triage due time past year 9999. The group stalls rather than guess
    /// V8's legacy parser or its expanded years.
    Time,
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

/// JavaScript's truthiness of a parsed value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `recipient ? "pending" : "no-recipient"`.
fn delivery(recipient: Option<&Value>) -> Option<String> {
    Some(
        if truthy(recipient) {
            "pending"
        } else {
            "no-recipient"
        }
        .to_owned(),
    )
}

/// `feedbackAttentionRule.triageSlaMinutes[priority]`, where the property
/// key is the priority's string. Any other key reads `undefined` or an
/// inherited member, either of which makes the due time NaN.
fn triage_minutes(priority: Option<&Value>) -> Result<Option<i64>, Stop> {
    Ok(match priority {
        Some(Value::String(s)) => match s.as_str() {
            "urgent" => Some(60),
            "high" => Some(240),
            "normal" => Some(1_440),
            "low" => Some(2_880),
            _ => None,
        },
        // `String(array)` could name a key; this port does not evaluate it.
        Some(Value::Array(_)) => return Err(Stop::ArrayBind("priority")),
        _ => None,
    })
}

/// `triageDueAt(actedAt, priority)`:
/// `new Date(Date.parse(openedAt) + minutes * 60_000).toISOString()`, which
/// throws on a NaN time.
fn triage_due_at(acted: Option<&Value>, priority: Option<&Value>) -> Result<String, Stop> {
    let Some(minutes) = triage_minutes(priority)? else {
        return Err(Stop::Poison);
    };
    let ms = match acted {
        // `Date.parse` of "undefined", "null", "true", "false" or
        // "[object Object]" is NaN.
        None | Some(Value::Null | Value::Bool(_) | Value::Object(_)) => return Err(Stop::Poison),
        Some(Value::String(text)) => match time::parse(text) {
            time::Parsed::Ms(ms) => ms,
            time::Parsed::NaN => return Err(Stop::Poison),
            time::Parsed::Unknown => return Err(Stop::Time),
        },
        Some(Value::Number(_) | Value::Array(_)) => return Err(Stop::Time),
    };
    time::iso(ms + minutes * 60_000).ok_or(Stop::Time)
}

/// `items.length`: an array's length, a string's UTF-16 length, an object's
/// own `length` member, `undefined` on a number or boolean, and the
/// `TypeError` on `undefined` or `null`.
fn items_length(items: Option<&Value>) -> Result<Option<String>, Stop> {
    match items {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Array(items)) => Ok(Some(items.len().to_string())),
        Some(Value::String(s)) => Ok(Some(js::length(s).to_string())),
        Some(Value::Object(map)) => bind(map.get("length"), "items.length"),
        Some(Value::Bool(_) | Value::Number(_)) => Ok(None),
    }
}

/// The incumbent's statement for a handled fact: `None` for one it leaves
/// alone (`opened` and the case facts it has no case for) and for another
/// type. The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |key: &str| data.get(key);
    let version = || Some(row.version.to_string());
    let recorded = || Some(row.recorded_at.clone());
    // `update`: the case, the assignment's value if any, the fact's time and
    // its version.
    let update = |sql: &'static str, value: Option<(&'static str, &str)>| {
        let mut values = vec![bind(get("caseId"), "caseId")?];
        if let Some((name, key)) = value {
            values.push(bind(get(key), name)?);
        }
        values.push(recorded());
        values.push(version());
        Ok::<_, Stop>(Some(Statement { sql, values }))
    };
    match row.kind.as_str() {
        ATTENTION_REQUESTED => {
            // The array literal runs `triageDueAt` before node-postgres sees
            // a bind, so its throw quarantines ahead of any refused bind.
            let triage = triage_due_at(get("actedAt"), get("priority"))?;
            let mut values = Vec::with_capacity(13);
            for name in [
                "attentionId",
                "caseId",
                "reason",
                "ruleVersion",
                "rating",
                "priority",
                "ownerId",
                "actedAt",
                "dueAt",
            ] {
                values.push(bind(get(name), name)?);
            }
            values.push(Some(triage));
            values.push(delivery(get("ownerId")));
            values.push(recorded());
            values.push(version());
            Ok(Some(Statement {
                sql: ATTENTION_REQUESTED_SQL,
                values,
            }))
        }
        ASSIGNED => update(ASSIGNED_SQL, Some(("ownerId", "ownerId"))),
        UNASSIGNED => update(UNASSIGNED_SQL, None),
        PRIORITY_SET => update(PRIORITY_SET_SQL, Some(("priority", "priority"))),
        DUE_DATE_SET => update(DUE_DATE_SET_SQL, Some(("dueAt", "dueAt"))),
        TRIAGED => update(TRIAGED_SQL, Some(("actedAt", "actedAt"))),
        CLOSED => update(CLOSED_SQL, Some(("actedAt", "actedAt"))),
        REOPENED => update(REOPENED_SQL, None),
        ATTENTION_DELIVERY_OUTCOME_RECORDED => Ok(Some(Statement {
            sql: ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL,
            values: vec![
                bind(get("attentionId"), "attentionId")?,
                bind(get("outcome"), "outcome")?,
                bind(get("deliveryReference"), "deliveryReference")?,
                bind(get("actedAt"), "actedAt")?,
                version(),
            ],
        })),
        DIGEST_REQUESTED => {
            // `data.items.length` is read before node-postgres sees a bind.
            let count = items_length(get("items"))?;
            let mut values = Vec::with_capacity(9);
            for name in [
                "digestId",
                "windowStart",
                "windowEnd",
                "groupKey",
                "recipientUserId",
            ] {
                values.push(bind(get(name), name)?);
            }
            values.push(count);
            values.push(bind(get("capped"), "capped")?);
            values.push(delivery(get("recipientUserId")));
            values.push(bind(get("requestedAt"), "requestedAt")?);
            Ok(Some(Statement {
                sql: DIGEST_REQUESTED_SQL,
                values,
            }))
        }
        DIGEST_DELIVERY_OUTCOME_RECORDED => Ok(Some(Statement {
            sql: DIGEST_DELIVERY_OUTCOME_RECORDED_SQL,
            values: vec![
                bind(get("digestId"), "digestId")?,
                bind(get("outcome"), "outcome")?,
                bind(get("deliveryReference"), "deliveryReference")?,
                bind(get("reportedAt"), "reportedAt")?,
            ],
        })),
        // `opened` and the case facts the attention row does not follow.
        _ => Ok(None),
    }
}
