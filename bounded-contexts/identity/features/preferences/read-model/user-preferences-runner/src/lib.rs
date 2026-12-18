//! The leased Identity user preferences replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake, readiness or serving change. Each stored preferences fact
//! becomes the write of the incumbent `buildUserPreferencesProjectionHandlers`
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "identity.identity-user-preferences-projection";
pub const PROJECTION: &str = "identity-user-preferences-projection";
pub const CHECKPOINT: &str = "identity-user-preferences-projection:identity:v1";
pub const LEASE: &str = "projection-group:identity.identity-user-preferences-projection";
pub const UPDATED: &str = "identity.user-preferences.updated";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [UPDATED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["identity."];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["identity_user_preferences"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_user_preferences";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "identity",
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
    rejected: "user preferences mutation rejected",
    interrupted: "user preferences transaction interrupted",
};

pub const UPDATED_SQL: &str = r#"INSERT INTO identity_user_preferences (
           user_id,
           color_mode,
           density,
           reduced_motion,
           locale,
           time_zone,
           updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (user_id) DO UPDATE
         SET color_mode = $2,
             density = $3,
             reduced_motion = $4,
             locale = $5,
             time_zone = $6,
             updated_at = $7"#;

/// The payload members bound before the fact's recorded time, in placeholder order.
pub const MEMBERS: [&str; 6] = [
    "userId",
    "colorMode",
    "density",
    "reducedMotion",
    "locale",
    "timeZone",
];

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent's handler reaches no throw
/// of its own, so every one of these stalls the group rather than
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
    if row.kind != UPDATED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stall::Data)?;
    plan_data(data, &row.recorded_at).map(Some)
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
pub fn plan_data(data: &Map<String, Value>, recorded_at: &str) -> Result<Statement, Stall> {
    let mut values = Vec::with_capacity(MEMBERS.len() + 1);
    for name in MEMBERS {
        values.push(bind(data.get(name), name)?);
    }
    values.push(Some(recorded_at.to_owned()));
    Ok(Statement {
        sql: UPDATED_SQL,
        values,
    })
}
