//! The leased Commercial Terms effective-date attention projection replay
//! pass, its replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored policy document fact becomes the
//! statement of the incumbent
//! `buildCommercialTermsEffectiveDateAttentionProjectionHandlers`, with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str =
    "platform-operations.commercial-terms-effective-date-attention-projection";
pub const PROJECTION: &str = "commercial-terms-effective-date-attention-projection";
pub const CHECKPOINT: &str =
    "commercial-terms-effective-date-attention-projection:commercial-terms:v1";
pub const LEASE: &str =
    "projection-group:platform-operations.commercial-terms-effective-date-attention-projection";
pub const CREATED: &str = "platform-policy.document.created";
pub const REVISED: &str = "platform-policy.document.revised";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [CREATED, REVISED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["platform_operations_commercial_terms_attention_pages"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "commercial-terms",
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
    rejected: "commercial terms attention mutation rejected",
    interrupted: "commercial terms attention transaction interrupted",
};

/// The incumbent's statement, byte for byte.
pub const UPSERT: &str = "INSERT INTO platform_operations_commercial_terms_attention_pages (\n       document_id,\n       document_kind,\n       label,\n       account_id,\n       status,\n       effective_from,\n       effective_until,\n       updated_at\n     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)\n     ON CONFLICT (document_id) DO UPDATE SET\n       document_kind = EXCLUDED.document_kind,\n       label = EXCLUDED.label,\n       account_id = EXCLUDED.account_id,\n       status = EXCLUDED.status,\n       effective_from = EXCLUDED.effective_from,\n       effective_until = EXCLUDED.effective_until,\n       updated_at = EXCLUDED.updated_at";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent's handler does with a fact.
#[derive(Debug, PartialEq)]
pub enum Step {
    Run(Statement),
    /// The policy key is neither a schedule's nor an agreement's: the handler
    /// returns without a statement.
    Skip,
    /// The handler throws: `data.policyKey` is not a string, so it has no
    /// `startsWith`. Its strict-per-stream policy quarantines the stream, and
    /// so does this port.
    Throw(&'static str),
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls here rather than write a
    /// different text.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// The incumbent's step for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step>, NotAnObject> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    // `documentKind(data.policyKey)`.
    let Some(Value::String(key)) = data.get("policyKey") else {
        return Ok(Some(Step::Throw("policyKey")));
    };
    let kind = if key.starts_with("commercial-terms.schedule.") {
        "schedule"
    } else if key.starts_with("commercial-terms.agreement.") {
        "agreement"
    } else {
        return Ok(Some(Step::Skip));
    };
    // `recordValue(data.value)`: an object, otherwise an empty record.
    let empty = Map::new();
    let value = data
        .get("value")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let document = data.get("documentId");
    let label = match value.get("label") {
        Some(Value::String(label)) if !js::trim(label).is_empty() => {
            Some(Value::String(js::trim(label).to_owned()))
        }
        _ => document.cloned(),
    };
    let account = match value.get("accountId") {
        Some(Value::String(account)) if kind == "agreement" => Some(account.clone()),
        _ => None,
    };
    let mut values = Vec::with_capacity(8);
    for (key, member) in [
        ("documentId", document),
        ("kind", Some(&Value::String(kind.to_owned()))),
        ("documentId", label.as_ref()),
    ] {
        match bind(key, member) {
            Ok(value) => values.push(value),
            Err(member) => return Ok(Some(Step::Stall(member))),
        }
    }
    values.push(account);
    for key in ["status", "effectiveFrom", "effectiveUntil"] {
        match bind(key, data.get(key)) {
            Ok(value) => values.push(value),
            Err(member) => return Ok(Some(Step::Stall(member))),
        }
    }
    values.push(Some(row.recorded_at.clone()));
    Ok(Some(Step::Run(Statement {
        sql: UPSERT,
        values,
    })))
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(key: &'static str, value: Option<&Value>) -> Result<Option<String>, &'static str> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(key),
        Some(value) => Some(js::stringify(value)),
    })
}
