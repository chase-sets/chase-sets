//! The leased Catalog attention dismissal replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored dismissal fact
//! becomes the write of the incumbent
//! `buildCatalogAttentionDismissalProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "catalog.catalog-attention-dismissal-projection";
pub const PROJECTION: &str = "catalog-attention-dismissal-projection";
pub const CHECKPOINT: &str = "catalog-attention-dismissal-projection:catalog:v1";
pub const LEASE: &str = "projection-group:catalog.catalog-attention-dismissal-projection";
pub const DEFERRED: &str = "catalog.attention-item.deferred";
pub const DISMISSED: &str = "catalog.attention-item.dismissed";
pub const RESTORED: &str = "catalog.attention-item.restored";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [DEFERRED, DISMISSED, RESTORED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["catalog."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["catalog_attention_dismissals"];
pub const TRUNCATE: &str = "TRUNCATE TABLE catalog_attention_dismissals";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "catalog",
    target: "catalog",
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
    rejected: "attention dismissal mutation rejected",
    interrupted: "attention dismissal transaction interrupted",
};

/// `upsertParkedItem`.
pub const PARKED_SQL: &str = r#"INSERT INTO catalog_attention_dismissals (item_key, kind, disposition, reason, deferred_until, actor, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (item_key) DO UPDATE SET
       kind = EXCLUDED.kind,
       disposition = EXCLUDED.disposition,
       reason = EXCLUDED.reason,
       deferred_until = EXCLUDED.deferred_until,
       actor = EXCLUDED.actor,
       updated_at = EXCLUDED.updated_at"#;
/// The restored handler's delete.
pub const RESTORED_SQL: &str = r#"DELETE FROM catalog_attention_dismissals WHERE item_key = $1"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent's handlers reach no throw
/// of their own, so every one of these stalls the group rather than
/// quarantining a stream; PostgreSQL's rejections still quarantine on both
/// sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stall {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stall> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stall::Data)?;
    plan_data(&row.kind, data, &row.recorded_at).map(Some)
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stall`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stall> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stall::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stall::ObjectBind(name)),
    })
}

/// The write for a payload object; `recorded_at` is `event.timing.recordedAt`.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    recorded_at: &str,
) -> Result<Statement, Stall> {
    let member = |name: &'static str| bind(data.get(name), name);
    if kind == RESTORED {
        return Ok(Statement {
            sql: RESTORED_SQL,
            values: vec![member("itemKey")?],
        });
    }
    // Dismissal binds a literal null deferral time.
    let (disposition, deferred_until) = if kind == DEFERRED {
        ("deferred", member("deferredUntil")?)
    } else {
        ("dismissed", None)
    };
    Ok(Statement {
        sql: PARKED_SQL,
        values: vec![
            member("itemKey")?,
            member("kind")?,
            Some(disposition.to_owned()),
            member("reason")?,
            deferred_until,
            member("actor")?,
            Some(recorded_at.to_owned()),
        ],
    })
}
