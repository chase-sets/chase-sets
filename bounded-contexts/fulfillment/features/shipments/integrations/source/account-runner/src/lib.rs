//! The leased Fulfillment account projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Identity account fact becomes the one statement of
//! the incumbent `buildFulfillmentAccountProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.account-projection";
pub const PROJECTION: &str = "fulfillment-account-projection";
pub const CHECKPOINT: &str = "fulfillment-account-projection:identity:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-account-projection";
pub const CREATED: &str = "identity.account.created";
pub const PROFILE_UPDATED: &str = "identity.account.profile-updated";
pub const SUSPENDED: &str = "identity.account.suspended";
pub const REACTIVATED: &str = "identity.account.reactivated";
pub const CLOSED: &str = "identity.account.closed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [CREATED, PROFILE_UPDATED, SUSPENDED, REACTIVATED, CLOSED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["fulfillment_account_pages"];
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "fulfillment",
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
    rejected: "fulfillment account mutation rejected",
    interrupted: "fulfillment account transaction interrupted",
};

/// `identity.account.created`.
pub const CREATED_SQL: &str = r#"INSERT INTO fulfillment_account_pages (
           account_id,
           display_name,
           status,
           updated_at
         ) VALUES ($1, $2, 'active', $3)
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at"#;

/// `identity.account.profile-updated`, which keeps a known status.
pub const PROFILE_SQL: &str = r#"INSERT INTO fulfillment_account_pages (
           account_id,
           display_name,
           status,
           updated_at
         ) VALUES (
           $1,
           $2,
           COALESCE((SELECT status FROM fulfillment_account_pages WHERE account_id = $1), 'active'),
           $3
         )
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           updated_at = EXCLUDED.updated_at"#;

pub const SUSPENDED_SQL: &str = r#"UPDATE fulfillment_account_pages
         SET status = 'suspended',
             updated_at = $2
         WHERE account_id = $1"#;

pub const REACTIVATED_SQL: &str = r#"UPDATE fulfillment_account_pages
         SET status = 'active',
             updated_at = $2
         WHERE account_id = $1"#;

pub const CLOSED_SQL: &str = r#"UPDATE fulfillment_account_pages
         SET status = 'closed',
             updated_at = $2
         WHERE account_id = $1"#;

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
                bind(data, "displayName")?,
                recorded,
            ],
        },
        // The stream's account id is read before the name is bound.
        PROFILE_UPDATED => {
            let account = stream_account()?;
            Statement {
                sql: PROFILE_SQL,
                values: vec![Some(account), bind(data, "displayName")?, recorded],
            }
        }
        _ => Statement {
            sql: match kind {
                SUSPENDED => SUSPENDED_SQL,
                REACTIVATED => REACTIVATED_SQL,
                _ => CLOSED_SQL,
            },
            values: vec![Some(stream_account()?), recorded],
        },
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
