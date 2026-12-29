//! The incumbent handlers' statements and binds for one stored fact.
use crate::{CREATED, EVENT_TYPES, REVISED, STREAM_PREFIX};
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value};

pub const UPSERT_DOCUMENT: &str = "INSERT INTO platform_policy_documents (
           document_id,
           policy_key,
           context_name,
           schema_summary,
           status,
           value,
           effective_from,
           effective_until,
           created_at,
           updated_at,
           stream_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $9, $10
         )
         ON CONFLICT (document_id) DO UPDATE
         SET policy_key = EXCLUDED.policy_key,
             context_name = EXCLUDED.context_name,
             schema_summary = EXCLUDED.schema_summary,
             status = EXCLUDED.status,
             value = EXCLUDED.value,
             effective_from = EXCLUDED.effective_from,
             effective_until = EXCLUDED.effective_until,
             updated_at = EXCLUDED.updated_at,
             stream_version = EXCLUDED.stream_version
         WHERE platform_policy_documents.stream_version < EXCLUDED.stream_version";

pub const REVISE_DOCUMENT: &str = "UPDATE platform_policy_documents
         SET status = $2,
             value = $3::jsonb,
             effective_from = $4,
             effective_until = $5,
             updated_at = $6,
             stream_version = $7
         WHERE document_id = $1
           AND stream_version < $7";

pub const INSERT_HISTORY: &str = "INSERT INTO platform_policy_document_history (
       document_id,
       policy_key,
       event_id,
       event_type,
       actor_user_id,
       status,
       value,
       effective_from,
       effective_until,
       recorded_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10
     )
     ON CONFLICT (event_id) DO UPDATE
     SET document_id = EXCLUDED.document_id,
         policy_key = EXCLUDED.policy_key,
         event_type = EXCLUDED.event_type,
         actor_user_id = EXCLUDED.actor_user_id,
         status = EXCLUDED.status,
         value = EXCLUDED.value,
         effective_from = EXCLUDED.effective_from,
         effective_until = EXCLUDED.effective_until,
         recorded_at = EXCLUDED.recorded_at";

/// A bind as node-postgres sends the incumbent's value: SQL NULL for null or
/// undefined, a string as text, the stream version as a number, and the
/// policy value as its `JSON.stringify` text.
#[derive(Debug, PartialEq, Eq)]
pub enum Bind<'a> {
    Null,
    Text(&'a str),
    Json(String),
    Version(i64),
}

#[derive(Debug, PartialEq, Eq)]
pub struct Statement<'a> {
    pub sql: &'static str,
    pub values: Vec<Bind<'a>>,
}

/// A fact this port does not plan. The incumbent applies some of these
/// (node-postgres binds a number or boolean as its text, and an absent actor
/// falls back to the event's audit actor, which the shared runner does not
/// read), so the runner stalls on them rather than quarantining the stream.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    WrongStream,
    Payload,
    Field(&'static str),
    Actor,
}

/// The statements one fact applies, in the incumbent's order, in one
/// transaction: the document row, then its history row.
pub fn plan(fact: &Fact) -> Result<Option<Vec<Statement<'_>>>, Refusal> {
    if EVENT_TYPES.contains(&fact.kind.as_str()) && !fact.stream.starts_with(STREAM_PREFIX) {
        return Err(Refusal::WrongStream);
    }
    plan_document(fact)
}

/// [`plan`] whatever the fact's stream is named after. Commercial Terms also
/// keeps documents on the streams of its schedules and agreements.
pub fn plan_document(fact: &Fact) -> Result<Option<Vec<Statement<'_>>>, Refusal> {
    let created = match fact.kind.as_str() {
        CREATED => true,
        REVISED => false,
        _ => return Ok(None),
    };
    // The incumbent's page read refuses a payload that is not an object.
    let data = fact.payload.as_object().ok_or(Refusal::Payload)?;
    let text = |key| text(data, key);
    let value = || match data.get("value") {
        // JSON.stringify(undefined) is undefined, which node-postgres binds as null.
        None => Bind::Null,
        Some(value) => Bind::Json(stringify(value)),
    };
    let actor = match data.get("actorUserId") {
        None | Some(Value::Null) => return Err(Refusal::Actor),
        Some(Value::String(s)) => Bind::Text(s),
        Some(_) => return Err(Refusal::Field("actorUserId")),
    };
    let recorded = Bind::Text(&fact.recorded_at);
    let document = if created {
        Statement {
            sql: UPSERT_DOCUMENT,
            values: vec![
                text("documentId")?,
                text("policyKey")?,
                text("contextName")?,
                text("schemaSummary")?,
                text("status")?,
                value(),
                text("effectiveFrom")?,
                text("effectiveUntil")?,
                Bind::Text(&fact.recorded_at),
                Bind::Version(fact.version),
            ],
        }
    } else {
        Statement {
            sql: REVISE_DOCUMENT,
            values: vec![
                text("documentId")?,
                text("status")?,
                value(),
                text("effectiveFrom")?,
                text("effectiveUntil")?,
                Bind::Text(&fact.recorded_at),
                Bind::Version(fact.version),
            ],
        }
    };
    let history = Statement {
        sql: INSERT_HISTORY,
        values: vec![
            text("documentId")?,
            text("policyKey")?,
            Bind::Text(&fact.id),
            Bind::Text(if created { "created" } else { "revised" }),
            actor,
            text("status")?,
            value(),
            text("effectiveFrom")?,
            text("effectiveUntil")?,
            recorded,
        ],
    };
    Ok(Some(vec![document, history]))
}

fn text<'a>(data: &'a Map<String, Value>, key: &'static str) -> Result<Bind<'a>, Refusal> {
    match data.get(key) {
        None | Some(Value::Null) => Ok(Bind::Null),
        Some(Value::String(s)) => Ok(Bind::Text(s)),
        Some(_) => Err(Refusal::Field(key)),
    }
}

/// `JSON.stringify` of the value node-postgres parsed from JSONB. Numbers go
/// through a double, as `JSON.parse` reads them; key order and string escapes
/// do not survive the `::jsonb` cast, so they need not match.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64().filter(|f| f.is_finite()) {
            Some(f) => out.push_str(ryu_js::Buffer::new().format_finite(f)),
            None => out.push_str("null"),
        },
        Value::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            out.push('{');
            for (i, (key, item)) in fields.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}
