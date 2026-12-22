//! The leased Identity founders cohort claim replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored claim becomes the
//! upsert of the incumbent `buildFoundersCohortProjectionHandlers` with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const PROJECTION: &str = "identity-founders-cohort-projection";
pub const CLAIMED: &str = "identity.founders-cohort.founder-number-claimed";
pub const EVENT_TYPES: [&str; 1] = [CLAIMED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
pub const OWNED_TABLES: &[&str] = &["identity_founder_claims"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_founder_claims";

pub const REPLAY: Replay = Replay {
    subscription: "identity.identity-founders-cohort-projection",
    projection: PROJECTION,
    source: "identity",
    target: "identity",
    version: 1,
    revision: 1,
    checkpoint: "identity-founders-cohort-projection:identity:v1",
    lease: "projection-group:identity.identity-founders-cohort-projection",
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "founder claim mutation rejected",
    interrupted: "founder claim transaction interrupted",
};

/// The incumbent's upsert, which an older stream version cannot overwrite.
pub const CLAIMED_SQL: &str = r#"INSERT INTO identity_founder_claims (
           account_id,
           founder_number,
           qualifying_act_type,
           qualifying_act_id,
           claimed_at,
           last_stream_version
         )
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (account_id) DO UPDATE
         SET founder_number = EXCLUDED.founder_number,
             qualifying_act_type = EXCLUDED.qualifying_act_type,
             qualifying_act_id = EXCLUDED.qualifying_act_id,
             claimed_at = EXCLUDED.claimed_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE identity_founder_claims.last_stream_version < EXCLUDED.last_stream_version"#;
/// The payload members the upsert binds, in order; the fact's stream version
/// is the last bind.
pub const MEMBERS: [&str; 5] = [
    "accountId",
    "founderNumber",
    "qualifyingActType",
    "qualifyingActId",
    "claimedAt",
];

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such a
/// row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// node-postgres's `prepareValue`: NULL for null or undefined, a string
/// itself, a number or boolean's text, an object's `JSON.stringify` and an
/// array the literal `arrayString` writes.
fn bind(value: Option<&Value>) -> Option<String> {
    match value.map(js_key_order) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(v @ (Value::Number(_) | Value::Object(_))) => Some(js::stringify(&v)),
        Some(Value::Array(items)) => Some(array_string(&items)),
    }
}

/// node-postgres's `arrayString`: NULL for null, a nested array in braces, and
/// any other element its `prepareValue` text, quoted with backslash escapes.
fn array_string(items: &[Value]) -> String {
    let mut out = String::from("{");
    for (i, item) in items.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        match item {
            Value::Null => out.push_str("NULL"),
            Value::Array(nested) => out.push_str(&array_string(nested)),
            Value::String(s) => escape_element(s, &mut out),
            Value::Bool(b) => escape_element(&b.to_string(), &mut out),
            other => escape_element(&js::stringify(other), &mut out),
        }
    }
    out.push('}');
    out
}

fn escape_element(text: &str, out: &mut String) {
    out.push('"');
    out.push_str(&text.replace('\\', "\\\\").replace('"', "\\\""));
    out.push('"');
}

/// A parsed value with each object's members in JavaScript's own-key order:
/// array-index keys ascending, then the rest in payload order.
fn js_key_order(value: &Value) -> Value {
    fn index(key: &str) -> Option<u32> {
        let canonical =
            key == "0" || (!key.starts_with('0') && key.bytes().all(|b| b.is_ascii_digit()));
        key.parse::<u32>()
            .ok()
            .filter(|n| canonical && *n < u32::MAX)
    }
    match value {
        Value::Array(items) => Value::Array(items.iter().map(js_key_order).collect()),
        Value::Object(fields) => {
            let mut indexed: Vec<(u32, &String, &Value)> = Vec::new();
            let mut named = Vec::new();
            for (key, item) in fields {
                match index(key) {
                    Some(n) => indexed.push((n, key, item)),
                    None => named.push((key, item)),
                }
            }
            indexed.sort_by_key(|(n, _, _)| *n);
            Value::Object(
                indexed
                    .into_iter()
                    .map(|(_, k, v)| (k, v))
                    .chain(named)
                    .map(|(k, v)| (k.clone(), js_key_order(v)))
                    .collect(),
            )
        }
        other => other.clone(),
    }
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, NotAnObject> {
    if row.kind != CLAIMED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    let mut values: Vec<Option<String>> =
        MEMBERS.iter().map(|name| bind(data.get(*name))).collect();
    values.push(Some(row.version.to_string()));
    Ok(Some(Statement {
        sql: CLAIMED_SQL,
        values,
    }))
}
