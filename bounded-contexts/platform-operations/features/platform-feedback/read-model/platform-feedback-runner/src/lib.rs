//! The leased Platform Operations platform feedback projection replay pass,
//! its replay-only recovery and the operator's blocked-stream
//! retry. No bootstrap, wake, readiness or serving change. Each stored
//! feedback fact becomes the one statement of the incumbent
//! `buildPlatformFeedbackProjectionHandlers`, with node-postgres's binds over
//! the payload, then the Operations Attention invalidation patch its
//! `publishOperationsAttentionChanges` wrapper records. See the README for
//! what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "platform-operations.experience-platform-feedback-projection";
pub const PROJECTION: &str = "experience-platform-feedback-projection";
pub const CHECKPOINT: &str = "experience-platform-feedback-projection:platform-operations:v1";
pub const LEASE: &str =
    "projection-group:platform-operations.experience-platform-feedback-projection";
pub const ARCHIVED: &str = "experience.platform-feedback.archived";
pub const OPERATOR_NOTE_RECORDED: &str = "experience.platform-feedback.operator-note-recorded";
pub const PROMPT_DISMISSED: &str = "experience.platform-feedback.prompt-dismissed";
pub const REVIEWED: &str = "experience.platform-feedback.reviewed";
pub const SUBMITTED: &str = "experience.platform-feedback.submitted";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 5] = [
    ARCHIVED,
    OPERATOR_NOTE_RECORDED,
    PROMPT_DISMISSED,
    REVIEWED,
    SUBMITTED,
];
/// The handler set's `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["platform-operations."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "experience_platform_feedback_pages",
    "experience_platform_feedback_prompt_pages",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "platform-operations",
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
    rejected: "platform feedback mutation rejected",
    interrupted: "platform feedback transaction interrupted",
};

/// One feedback about a thing in a workflow of an account is shown, the first. Another writes no row.
pub const SUBMITTED_SQL: &str = r#"INSERT INTO experience_platform_feedback_pages (
           feedback_id,
           user_id,
           account_id,
           rating,
           topic,
           comment,
           follow_up_consent,
           workflow,
           source_route_path,
           related_entities,
           related_entity_key,
           status,
           submitted_at,
           updated_at
         )
         SELECT $1::text, $2::text, $3::text, $4::integer, $5::text, $6::text, $7::boolean, $8::text, $9::text,
           $10::jsonb, $11::text, 'new', $12::timestamptz, $12::timestamptz
         WHERE NOT EXISTS (
           SELECT 1
           FROM experience_platform_feedback_pages AS earlier
           WHERE earlier.account_id = $3::text
             AND earlier.workflow = $8::text
             AND earlier.related_entity_key = $11::text
             AND earlier.feedback_id <> $1::text
         )
         ON CONFLICT (feedback_id) DO UPDATE
         SET rating = EXCLUDED.rating,
             topic = EXCLUDED.topic,
             comment = EXCLUDED.comment,
             follow_up_consent = EXCLUDED.follow_up_consent,
             workflow = EXCLUDED.workflow,
             source_route_path = EXCLUDED.source_route_path,
             related_entities = EXCLUDED.related_entities,
             related_entity_key = EXCLUDED.related_entity_key,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at"#;

pub const PROMPT_DISMISSED_SQL: &str = r#"INSERT INTO experience_platform_feedback_prompt_pages (
           prompt_id,
           user_id,
           account_id,
           workflow,
           source_route_path,
           related_entities,
           related_entity_key,
           dismissed_at,
           snoozed_until,
           updated_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $8
         )
         ON CONFLICT (prompt_id) DO UPDATE
         SET source_route_path = EXCLUDED.source_route_path,
             related_entities = EXCLUDED.related_entities,
             related_entity_key = EXCLUDED.related_entity_key,
             dismissed_at = EXCLUDED.dismissed_at,
             snoozed_until = EXCLUDED.snoozed_until,
             updated_at = EXCLUDED.updated_at"#;

pub const REVIEWED_SQL: &str = r#"UPDATE experience_platform_feedback_pages
         SET status = 'reviewed',
             reviewed_by_user_id = $2,
             reviewed_at = $3,
             updated_at = $3
         WHERE feedback_id = $1"#;

pub const ARCHIVED_SQL: &str = r#"UPDATE experience_platform_feedback_pages
         SET status = 'archived',
             archived_by_user_id = $2,
             archived_at = $3,
             updated_at = $3
         WHERE feedback_id = $1"#;

pub const OPERATOR_NOTE_RECORDED_SQL: &str = r#"UPDATE experience_platform_feedback_pages
         SET operator_notes = operator_notes || $2::jsonb,
             updated_at = $3
         WHERE feedback_id = $1
           AND NOT operator_notes @> $4::jsonb"#;

/// `OPERATIONS_ATTENTION_REALTIME_TOPIC`, the one topic of the queue.
pub const ATTENTION_TOPIC: &str = "platform-operations:admin:operations-attention";
/// The queue source the services wrap this projection's handlers with.
pub const ATTENTION_SOURCE: &str = "platform-feedback-unreviewed";

/// `platformOperationsRealtimeTopicPolicyManifest`'s one policy,
/// `platform-operations-attention`.
pub fn attention_topic(topic: &str) -> bool {
    topic == ATTENTION_TOPIC
}

/// `createOperationsAttentionInvalidationPatch` for this projection: it names
/// only the source, never the feedback, so it is the same for every fact.
pub fn invalidation() -> Value {
    json!({
        "kind": "projection.patch",
        "context": "platform-operations",
        "projection": PROJECTION,
        "topics": [ATTENTION_TOPIC],
        "changes": [{
            "op": "summary",
            "entity": "platformOperations.operationsAttention",
            "id": ATTENTION_SOURCE,
            "value": { "source": ATTENTION_SOURCE },
        }],
    })
}

/// Every statement this port runs, with its placeholder count.
pub const STATEMENTS: [(&str, usize); 5] = [
    (SUBMITTED_SQL, 12),
    (PROMPT_DISMISSED_SQL, 9),
    (REVIEWED_SQL, 3),
    (ARCHIVED_SQL, 3),
    (OPERATOR_NOTE_RECORDED_SQL, 4),
];

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. Every handler reads only top-level
/// members of an object payload, so none throws before its statement and
/// there is no quarantine of the port's own.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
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

/// `JSON.stringify(member)`: undefined gives undefined, which binds NULL;
/// any parsed value, null included, gives its JSON text.
fn stringify(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `JSON.stringify([{ ...members }])` over the payload's members, leaving out
/// the undefined ones. Its member order may differ from the incumbent's; the
/// statement parses it as `jsonb`, which keeps no order.
fn note(data: &Map<String, Value>, members: &[(&str, &str)]) -> String {
    let mut picked = Map::new();
    for (key, member) in members {
        if let Some(value) = data.get(*member) {
            picked.insert((*key).to_owned(), value.clone());
        }
    }
    js::stringify(&Value::Array(vec![Value::Object(picked)]))
}

/// The incumbent's statement for a handled fact, `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let get = |key: &str| data.get(key);
    let binds = |names: &[&'static str]| -> Result<Vec<Option<String>>, Stop> {
        names.iter().map(|name| bind(get(name), name)).collect()
    };
    let statement = match row.kind.as_str() {
        SUBMITTED => {
            let mut values = binds(&[
                "feedbackId",
                "userId",
                "accountId",
                "rating",
                "topic",
                "comment",
                "followUpConsent",
                "workflow",
                "sourceRoutePath",
            ])?;
            values.push(stringify(get("relatedEntities")));
            values.extend(binds(&["relatedEntityKey", "submittedAt"])?);
            Statement {
                sql: SUBMITTED_SQL,
                values,
            }
        }
        PROMPT_DISMISSED => {
            let mut values = binds(&[
                "promptId",
                "userId",
                "accountId",
                "workflow",
                "sourceRoutePath",
            ])?;
            values.push(stringify(get("relatedEntities")));
            values.extend(binds(&["relatedEntityKey", "dismissedAt", "snoozedUntil"])?);
            Statement {
                sql: PROMPT_DISMISSED_SQL,
                values,
            }
        }
        REVIEWED => Statement {
            sql: REVIEWED_SQL,
            values: binds(&["feedbackId", "reviewedByUserId", "reviewedAt"])?,
        },
        ARCHIVED => Statement {
            sql: ARCHIVED_SQL,
            values: binds(&["feedbackId", "archivedByUserId", "archivedAt"])?,
        },
        _ => Statement {
            sql: OPERATOR_NOTE_RECORDED_SQL,
            values: vec![
                bind(get("feedbackId"), "feedbackId")?,
                Some(note(
                    data,
                    &[
                        ("noteId", "noteId"),
                        ("body", "body"),
                        ("recordedByUserId", "recordedByUserId"),
                        ("recordedAt", "recordedAt"),
                    ],
                )),
                bind(get("recordedAt"), "recordedAt")?,
                Some(note(data, &[("noteId", "noteId")])),
            ],
        },
    };
    Ok(Some(statement))
}
