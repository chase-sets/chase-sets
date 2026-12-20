//! The leased Auth session replay pass, its truncating reset-and-replay
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored session fact becomes the writes of
//! the incumbent `buildSessionProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.auth-session-projection";
pub const PROJECTION: &str = "auth-session-projection";
pub const CHECKPOINT: &str = "auth-session-projection:auth:v1";
pub const LEASE: &str = "projection-group:auth.auth-session-projection";
pub const ACCOUNT_SWITCHED: &str = "auth.session.account-switched";
pub const EXPIRED: &str = "auth.session.expired";
pub const REVOKED: &str = "auth.session.revoked";
pub const STARTED: &str = "auth.session.started";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [ACCOUNT_SWITCHED, EXPIRED, REVOKED, STARTED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["auth."];
/// `AUTH_SESSION_STREAM_PREFIX`, which `extractIdFromStreamId` strips.
pub const SESSION_STREAM_PREFIX: &str = "auth.session-";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["identity_sessions", "identity_session_lookup"];
pub const TRUNCATE: &str = "TRUNCATE TABLE identity_sessions, identity_session_lookup";
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "auth",
    target: "auth",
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
    rejected: "session mutation rejected",
    interrupted: "session transaction interrupted",
};

/// The started handler's `upsertRow`, as the helper renders it.
pub const STARTED_SQL: &str = "INSERT INTO identity_sessions (session_id, user_id, account_id, available_account_ids, authentication_method, status, expires_at, started_at, session_generation, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10) ON CONFLICT (session_id) DO UPDATE SET user_id = EXCLUDED.user_id, account_id = EXCLUDED.account_id, available_account_ids = EXCLUDED.available_account_ids, authentication_method = EXCLUDED.authentication_method, status = EXCLUDED.status, expires_at = EXCLUDED.expires_at, started_at = EXCLUDED.started_at, session_generation = EXCLUDED.session_generation, updated_at = EXCLUDED.updated_at";
/// The account-switched handler's two `updateRow` calls: existing rows only.
pub const SESSION_ACCOUNT_SQL: &str =
    "UPDATE identity_sessions SET account_id = $1, updated_at = $2 WHERE session_id = $3";
pub const LOOKUP_ACCOUNT_SQL: &str =
    "UPDATE identity_session_lookup SET account_id = $1, updated_at = $2 WHERE session_id = $3";
/// Revoked and expired, as `transitionStatus` renders them on each table,
/// with the status bound as text.
pub const SESSION_STATUS_SQL: &str =
    "UPDATE identity_sessions SET status = $1, updated_at = $2 WHERE session_id = $3";
pub const LOOKUP_STATUS_SQL: &str =
    "UPDATE identity_session_lookup SET status = $1, updated_at = $2 WHERE session_id = $3";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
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
    /// The incumbent's handler throws (`extractIdFromStreamId` on a stream
    /// outside `auth.session-`), which quarantines the stream.
    Poison(&'static str),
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

/// The helpers' `JSON.stringify(value)` for a `jsonb` cast: undefined binds
/// SQL NULL, anything else its JSON text (a JSON `null` included). PostgreSQL
/// parses the text into jsonb, so the member order of an object does not
/// change the stored value.
pub fn jsonb(value: Option<&Value>) -> Option<String> {
    value.map(js::stringify)
}

/// `sessionGenerationOf(event.data) ?? 0`: a safe, non-negative integer
/// number as `String` renders it, and 0 for an absent or any other value.
pub fn session_generation(value: Option<&Value>) -> String {
    let generation = value
        .and_then(Value::as_f64)
        .filter(|f| f.fract() == 0.0 && f.abs() <= MAX_SAFE_INTEGER && *f >= 0.0);
    // -0 is a safe integer that `String` renders as "0".
    format!("{}", generation.map_or(0, |f| f as i64))
}

/// The incumbent's statements for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Vec<Statement>>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    plan_data(&row.kind, data, &row.stream, &row.recorded_at).map(Some)
}

/// The statements for a payload object; `recorded_at` is
/// `event.timing.recordedAt`. Each handler's throw comes before its binds, as
/// in the incumbent, whose transaction rolls back whatever it bound first.
pub fn plan_data(
    kind: &str,
    data: &Map<String, Value>,
    stream: &str,
    recorded_at: &str,
) -> Result<Vec<Statement>, Stop> {
    let member = |name: &'static str| bind(data.get(name), name);
    let recorded = || Some(recorded_at.to_owned());
    // extractIdFromStreamId throws on another prefix.
    let stream_key = || {
        stream
            .strip_prefix(SESSION_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(match kind {
        STARTED => vec![Statement {
            sql: STARTED_SQL,
            values: vec![
                member("sessionId")?,
                member("userId")?,
                member("accountId")?,
                jsonb(data.get("availableAccountIds")),
                member("authenticationMethod")?,
                Some("active".to_owned()),
                member("expiresAt")?,
                recorded(),
                Some(session_generation(data.get("sessionGeneration"))),
                recorded(),
            ],
        }],
        ACCOUNT_SWITCHED => {
            let session_id = Some(stream_key()?);
            let values = vec![member("accountId")?, recorded(), session_id];
            vec![
                Statement {
                    sql: SESSION_ACCOUNT_SQL,
                    values: values.clone(),
                },
                Statement {
                    sql: LOOKUP_ACCOUNT_SQL,
                    values,
                },
            ]
        }
        _ => {
            let session_id = Some(stream_key()?);
            let status = if kind == REVOKED {
                "revoked"
            } else {
                "expired"
            };
            let values = vec![Some(status.to_owned()), recorded(), session_id];
            vec![
                Statement {
                    sql: SESSION_STATUS_SQL,
                    values: values.clone(),
                },
                Statement {
                    sql: LOOKUP_STATUS_SQL,
                    values,
                },
            ]
        }
    })
}
