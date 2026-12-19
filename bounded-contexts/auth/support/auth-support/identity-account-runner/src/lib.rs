//! The leased Auth identity account projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Identity account fact becomes the one statement of
//! the incumbent `buildAuthIdentityAccountProjectionHandlers`, with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.identity-account-projection";
pub const PROJECTION: &str = "auth-identity-account-projection";
pub const CHECKPOINT: &str = "auth-identity-account-projection:identity:v1";
pub const LEASE: &str = "projection-group:auth.auth-identity-account-projection";
pub const CREATED: &str = "identity.account.created";
pub const PROFILE_UPDATED: &str = "identity.account.profile-updated";
pub const SUSPENDED: &str = "identity.account.suspended";
pub const REACTIVATED: &str = "identity.account.reactivated";
pub const CLOSED: &str = "identity.account.closed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [CREATED, PROFILE_UPDATED, SUSPENDED, REACTIVATED, CLOSED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["auth_identity_accounts"];
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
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
    rejected: "auth identity account mutation rejected",
    interrupted: "auth identity account transaction interrupted",
};

/// `identity.account.created`, as `upsertRow` renders it.
pub const CREATED_SQL: &str = "INSERT INTO auth_identity_accounts (account_id, name, display_name, account_type, status, updated_at) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (account_id) DO UPDATE SET name = EXCLUDED.name, display_name = EXCLUDED.display_name, account_type = EXCLUDED.account_type, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at";

/// `identity.account.profile-updated`, as `updateRow` renders it: an
/// existing row only.
pub const PROFILE_SQL: &str =
    "UPDATE auth_identity_accounts SET name = $1, display_name = $2, updated_at = $3 WHERE account_id = $4";

/// Suspended, reactivated and closed, as `transitionStatus` renders them, with
/// the status bound as text.
pub const STATUS_SQL: &str =
    "UPDATE auth_identity_accounts SET status = $1, updated_at = $2 WHERE account_id = $3";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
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
    /// A value node-postgres binds as an array literal, or an object it binds
    /// as `JSON.stringify` text in the key order its jsonb payload parsed to.
    /// This port renders neither, so the group stalls rather than write a
    /// different text.
    Bind(&'static str),
    /// The handler throws: a stream id without the account prefix. Its
    /// strict-per-stream policy quarantines the stream, and so does this port.
    Poison(&'static str),
}

/// The incumbent's statement for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let recorded = Some(row.recorded_at.clone());
    let stream_account = || {
        row.stream
            .strip_prefix(ACCOUNT_STREAM_PREFIX)
            .map(str::to_owned)
            .ok_or(Stop::Poison("streamId"))
    };
    Ok(Some(match kind {
        CREATED => Statement {
            sql: CREATED_SQL,
            values: vec![
                bind(data, "accountId")?,
                bind(data, "name")?,
                bind(data, "displayName")?,
                bind(data, "accountType")?,
                Some("active".into()),
                recorded,
            ],
        },
        // The stream's account id is read before the members are bound.
        PROFILE_UPDATED => {
            let account = stream_account()?;
            Statement {
                sql: PROFILE_SQL,
                values: vec![
                    bind(data, "name")?,
                    bind(data, "displayName")?,
                    recorded,
                    Some(account),
                ],
            }
        }
        _ => {
            let account = stream_account()?;
            let status = match kind {
                SUSPENDED => "suspended",
                REACTIVATED => "active",
                _ => "closed",
            };
            Statement {
                sql: STATUS_SQL,
                values: vec![Some(status.into()), recorded, Some(account)],
            }
        }
    }))
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}
