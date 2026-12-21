//! The leased Customer Feedback case projection replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored case fact
//! becomes the two statements of the incumbent
//! `buildFeedbackCaseProjectionHandlers`: the current-state insert or guarded
//! update, then the timeline insert, with node-postgres's binds over the
//! passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "customer-feedback.customer-feedback-feedback-case-projection";
pub const PROJECTION: &str = "customer-feedback-feedback-case-projection";
pub const CHECKPOINT: &str = "customer-feedback-feedback-case-projection:customer-feedback:v1";
pub const LEASE: &str =
    "projection-group:customer-feedback.customer-feedback-feedback-case-projection";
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
pub const EVENT_TYPES: [&str; 19] = [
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
    "customer_feedback_feedback_cases",
    "customer_feedback_feedback_case_timeline",
];
pub const TRUNCATE: &str =
    "TRUNCATE TABLE customer_feedback_feedback_cases, customer_feedback_feedback_case_timeline";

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
    rejected: "customer feedback case mutation rejected",
    interrupted: "customer feedback case transaction interrupted",
};

pub const OPENED_SQL: &str = r#"INSERT INTO customer_feedback_feedback_cases (
           case_id, stream_id, invitation_id, survey_kind, survey_version, question_version,
           rating, submission_idempotency_key, submitted_at, open_reason, status, priority,
           consent_status, consent_version, consent_statement, consent_subject_account_id,
           consent_purpose, consent_applicability, consent_granted_at, consent_withdrawn_at,
           follow_up_status, follow_up_delivery_status, opened_at, created_at, updated_at, last_stream_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'new', $11,
           $12, $13, $14, $15, $16, $17, $18, $19, 'not-requested', 'not-requested', $20, $21, $21, $22
         )
         ON CONFLICT (case_id) DO UPDATE
         SET updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE customer_feedback_feedback_cases.last_stream_version < EXCLUDED.last_stream_version"#;

/// The incumbent's `update`: the assignments, then the fact's time and
/// version, under the version guard.
macro_rules! update {
    ($assignments:expr) => {
        concat!(
            "UPDATE customer_feedback_feedback_cases\n     SET ",
            $assignments,
            ", updated_at = $2, last_stream_version = $3\n     WHERE case_id = $1\n       AND last_stream_version < $3"
        )
    };
}

pub const TRIAGED_SQL: &str = update!("status = 'triaged', triaged_at = $4");
pub const ASSIGNED_SQL: &str = update!("owner_id = $4");
pub const UNASSIGNED_SQL: &str = update!("owner_id = NULL");
pub const PRIORITY_SET_SQL: &str = update!("priority = $4");
pub const DUE_DATE_SET_SQL: &str = update!("due_at = $4");
pub const DISPOSITION_SET_SQL: &str = update!(
    "status = 'actioned', disposition = $4, duplicate_of_case_id = $5, actioned_at = $6,
         follow_up_status = CASE
           WHEN $4 IN ('duplicate', 'spam', 'redacted') AND follow_up_status IN ('requested', 'sent')
             THEN 'cancelled'
           ELSE follow_up_status
         END"
);
pub const WORK_ITEM_LINKED_SQL: &str = update!("work_items = work_items || $4::jsonb");
pub const WORK_ITEM_UNLINKED_SQL: &str = update!(
    "work_items = COALESCE((
           SELECT jsonb_agg(item)
           FROM jsonb_array_elements(work_items) AS item
           WHERE NOT (item @> $4::jsonb)
         ), '[]'::jsonb)"
);
pub const FOLLOW_UP_REQUESTED_SQL: &str = update!(
    "follow_up_status = 'requested', follow_up_delivery_status = $4,
         follow_up_channel = $5, follow_up_template_version = $6"
);
pub const FOLLOW_UP_SENT_SQL: &str = update!(
    "follow_up_status = 'sent', follow_up_delivery_status = 'sent', follow_up_delivery_reference = $4,
         follow_up_channel = $5, follow_up_template_version = $6, follow_up_sent_at = $7"
);
pub const FOLLOW_UP_DELIVERY_OUTCOME_RECORDED_SQL: &str = update!(
    "follow_up_delivery_status = $4, follow_up_delivery_reference = COALESCE($5, follow_up_delivery_reference),
         follow_up_channel = COALESCE($6, follow_up_channel), follow_up_template_version = COALESCE($7, follow_up_template_version),
         follow_up_sent_at = CASE WHEN $4 = 'sent' THEN $8 ELSE follow_up_sent_at END,
         follow_up_status = CASE
           WHEN $4 = 'sent' THEN 'sent'
           WHEN $4 IN ('suppressed', 'retry-exhausted', 'no-recipient') THEN 'cancelled'
           ELSE follow_up_status
         END"
);
pub const FOLLOW_UP_OUTCOME_RECORDED_SQL: &str =
    update!("follow_up_status = 'completed', follow_up_outcome = $4");
pub const ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL: &str =
    update!("attention_delivery_status = $4, attention_delivery_reference = $5");
pub const FOLLOW_UP_CONSENT_WITHDRAWN_SQL: &str = update!(
    "consent_status = 'withdrawn', consent_withdrawn_at = $4,
         follow_up_status = CASE
           WHEN follow_up_status IN ('requested', 'sent') THEN 'cancelled'
           ELSE follow_up_status
         END"
);
pub const RESPONSE_REDACTED_SQL: &str = update!(
    "status = 'actioned', disposition = 'redacted', actioned_at = $4,
         consent_status = 'withdrawn', consent_withdrawn_at = $4,
         consent_subject_account_id = CASE WHEN $5 <> 'response-content' THEN '[redacted]' ELSE consent_subject_account_id END,
         submission_idempotency_key = CASE WHEN $5 <> 'response-content' THEN 'redacted:' || case_id ELSE submission_idempotency_key END,
         follow_up_status = 'cancelled',
         follow_up_delivery_status = CASE WHEN follow_up_delivery_status = 'sent' THEN 'sent' ELSE 'suppressed' END"
);
pub const CLOSED_SQL: &str = update!("status = 'closed', closed_at = $4");
pub const REOPENED_SQL: &str = update!(
    "status = 'triaged', disposition = NULL, duplicate_of_case_id = NULL,
         actioned_at = NULL, closed_at = NULL, reopened_at = $4,
         follow_up_status = CASE WHEN follow_up_status = 'cancelled' THEN 'not-requested' ELSE follow_up_status END"
);
pub const ATTENTION_REQUESTED_SQL: &str =
    update!("attention_delivery_status = $4, attention_delivery_reference = NULL");

pub const TIMELINE_SQL: &str = r#"INSERT INTO customer_feedback_feedback_case_timeline (
       case_id, stream_version, event_type, actor_id, acted_at, event_data, recorded_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (case_id, stream_version) DO NOTHING"#;

/// Every statement this port runs, with its placeholder count.
pub const STATEMENTS: [(&str, usize); 20] = [
    (OPENED_SQL, 22),
    (TRIAGED_SQL, 4),
    (ASSIGNED_SQL, 4),
    (UNASSIGNED_SQL, 3),
    (PRIORITY_SET_SQL, 4),
    (DUE_DATE_SET_SQL, 4),
    (DISPOSITION_SET_SQL, 6),
    (WORK_ITEM_LINKED_SQL, 4),
    (WORK_ITEM_UNLINKED_SQL, 4),
    (FOLLOW_UP_REQUESTED_SQL, 6),
    (FOLLOW_UP_SENT_SQL, 7),
    (FOLLOW_UP_DELIVERY_OUTCOME_RECORDED_SQL, 8),
    (FOLLOW_UP_OUTCOME_RECORDED_SQL, 4),
    (ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL, 5),
    (FOLLOW_UP_CONSENT_WITHDRAWN_SQL, 4),
    (RESPONSE_REDACTED_SQL, 5),
    (CLOSED_SQL, 4),
    (REOPENED_SQL, 4),
    (ATTENTION_REQUESTED_SQL, 4),
    (TIMELINE_SQL, 7),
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
    /// The incumbent handler throws (a `TypeError` reading a member of a
    /// missing or null nested object), so the stream is quarantined on both
    /// sides.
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

/// `value ?? fallback` bound: the fallback text when nullish.
fn or(value: Option<&Value>, fallback: &str, name: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(Some(fallback.to_owned())),
        some => bind(some, name),
    }
}

/// `workItemIdentity(workItem)`: `{ kind, reference }`, whose undefined
/// members `JSON.stringify` leaves out.
fn identity(work_item: Option<&Value>) -> Result<String, Stop> {
    let mut picked = Map::new();
    for key in ["kind", "reference"] {
        if let Some(value) = read(work_item, key)? {
            picked.insert(key.to_owned(), value.clone());
        }
    }
    Ok(js::stringify(&Value::Object(picked)))
}

/// The incumbent's two statements for a handled fact, `None` for another
/// type. The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<[Statement; 2]>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |key: &str| data.get(key);
    let version = || Some(row.version.to_string());
    let recorded = || Some(row.recorded_at.clone());
    // `update`'s leading binds: the case, the fact's time and its version.
    let head = || -> Result<Vec<Option<String>>, Stop> {
        Ok(vec![bind(get("caseId"), "caseId")?, recorded(), version()])
    };
    let update = |sql: &'static str, tail: Vec<Option<String>>| -> Result<Statement, Stop> {
        let mut values = head()?;
        values.extend(tail);
        Ok(Statement { sql, values })
    };
    let acted = || bind(get("actedAt"), "actedAt");
    let current = match row.kind.as_str() {
        OPENED => {
            // Every nested read happens before node-postgres sees a bind, so
            // a throw quarantines the stream ahead of any refused bind.
            let source = get("sourceResponse");
            let survey = read(source, "surveyVersion")?;
            let consent = get("consent");
            let reads = [
                read(source, "invitationId")?,
                read(survey, "surveyKind")?,
                read(survey, "surveyVersion")?,
                read(survey, "questionVersion")?,
                read(source, "rating")?,
                read(source, "submissionIdempotencyKey")?,
                read(source, "submittedAt")?,
                get("openReason"),
                get("priority"),
                read(consent, "status")?,
                read(consent, "version")?,
                read(consent, "statement")?,
                read(consent, "subjectAccountId")?,
                read(consent, "purpose")?,
                read(consent, "applicability")?,
                read(consent, "grantedAt")?,
                read(consent, "withdrawnAt")?,
                get("actedAt"),
            ];
            const NAMES: [&str; 18] = [
                "invitationId",
                "surveyKind",
                "surveyVersion",
                "questionVersion",
                "rating",
                "submissionIdempotencyKey",
                "submittedAt",
                "openReason",
                "priority",
                "consent.status",
                "consent.version",
                "consent.statement",
                "consent.subjectAccountId",
                "consent.purpose",
                "consent.applicability",
                "consent.grantedAt",
                "consent.withdrawnAt",
                "actedAt",
            ];
            let mut values = vec![bind(get("caseId"), "caseId")?, Some(row.stream.clone())];
            for (value, name) in reads.into_iter().zip(NAMES) {
                values.push(bind(value, name)?);
            }
            values.push(recorded());
            values.push(version());
            Statement {
                sql: OPENED_SQL,
                values,
            }
        }
        TRIAGED => update(TRIAGED_SQL, vec![acted()?])?,
        ASSIGNED => update(ASSIGNED_SQL, vec![bind(get("ownerId"), "ownerId")?])?,
        UNASSIGNED => update(UNASSIGNED_SQL, vec![])?,
        PRIORITY_SET => update(PRIORITY_SET_SQL, vec![bind(get("priority"), "priority")?])?,
        DUE_DATE_SET => update(DUE_DATE_SET_SQL, vec![bind(get("dueAt"), "dueAt")?])?,
        DISPOSITION_SET => update(
            DISPOSITION_SET_SQL,
            vec![
                bind(get("disposition"), "disposition")?,
                bind(get("duplicateOfCaseId"), "duplicateOfCaseId")?,
                acted()?,
            ],
        )?,
        WORK_ITEM_LINKED => {
            // `JSON.stringify([linked.workItem])`: undefined renders null.
            let item = get("workItem").cloned().unwrap_or(Value::Null);
            update(
                WORK_ITEM_LINKED_SQL,
                vec![Some(js::stringify(&Value::Array(vec![item])))],
            )?
        }
        WORK_ITEM_UNLINKED => {
            let picked = identity(get("workItem"))?;
            update(WORK_ITEM_UNLINKED_SQL, vec![Some(picked)])?
        }
        FOLLOW_UP_REQUESTED => update(
            FOLLOW_UP_REQUESTED_SQL,
            vec![
                Some(delivery(get("recipientAccountId"))),
                or(get("channel"), "web", "channel")?,
                or(get("templateVersion"), "1", "templateVersion")?,
            ],
        )?,
        FOLLOW_UP_SENT => update(
            FOLLOW_UP_SENT_SQL,
            vec![
                bind(get("deliveryReference"), "deliveryReference")?,
                or(get("channel"), "web", "channel")?,
                or(get("templateVersion"), "1", "templateVersion")?,
                acted()?,
            ],
        )?,
        FOLLOW_UP_DELIVERY_OUTCOME_RECORDED => update(
            FOLLOW_UP_DELIVERY_OUTCOME_RECORDED_SQL,
            vec![
                bind(get("outcome"), "outcome")?,
                bind(get("deliveryReference"), "deliveryReference")?,
                // `?? null` binds as the member itself would.
                bind(get("channel"), "channel")?,
                bind(get("templateVersion"), "templateVersion")?,
                acted()?,
            ],
        )?,
        FOLLOW_UP_OUTCOME_RECORDED => update(
            FOLLOW_UP_OUTCOME_RECORDED_SQL,
            vec![bind(get("outcome"), "outcome")?],
        )?,
        ATTENTION_DELIVERY_OUTCOME_RECORDED => update(
            ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL,
            vec![
                bind(get("outcome"), "outcome")?,
                bind(get("deliveryReference"), "deliveryReference")?,
            ],
        )?,
        FOLLOW_UP_CONSENT_WITHDRAWN => update(FOLLOW_UP_CONSENT_WITHDRAWN_SQL, vec![acted()?])?,
        RESPONSE_REDACTED => update(
            RESPONSE_REDACTED_SQL,
            vec![acted()?, bind(get("scope"), "scope")?],
        )?,
        CLOSED => update(CLOSED_SQL, vec![acted()?])?,
        REOPENED => update(REOPENED_SQL, vec![acted()?])?,
        _ => update(
            ATTENTION_REQUESTED_SQL,
            vec![Some(delivery(get("ownerId")))],
        )?,
    };
    let timeline = Statement {
        sql: TIMELINE_SQL,
        values: vec![
            bind(get("caseId"), "caseId")?,
            version(),
            Some(row.kind.clone()),
            bind(get("actorId"), "actorId")?,
            acted()?,
            Some(js::stringify(&row.payload)),
            recorded(),
        ],
    };
    Ok(Some([current, timeline]))
}

/// `recipient ? "pending" : "no-recipient"`.
fn delivery(recipient: Option<&Value>) -> String {
    if truthy(recipient) {
        "pending"
    } else {
        "no-recipient"
    }
    .to_owned()
}
