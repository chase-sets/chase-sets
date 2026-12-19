//! The leased Commercial Terms account projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake or readiness. Each stored Identity account fact becomes the one
//! statement of the incumbent `buildCommercialTermsAccountProjectionHandlers`,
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

pub const SUBSCRIPTION: &str = "commercial-terms.account-projection";
pub const PROJECTION: &str = "commercial-terms-account-projection";
pub const CHECKPOINT: &str = "commercial-terms-account-projection:identity:v1";
pub const LEASE: &str = "projection-group:commercial-terms.commercial-terms-account-projection";
pub const CREATED: &str = "identity.account.created";
pub const PROFILE_UPDATED: &str = "identity.account.profile-updated";
pub const FOUNDERS_WINDOW_OPENED: &str = "identity.account.founders-window-opened";
pub const SUSPENDED: &str = "identity.account.suspended";
pub const REACTIVATED: &str = "identity.account.reactivated";
pub const CLOSED: &str = "identity.account.closed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [
    CREATED,
    PROFILE_UPDATED,
    FOUNDERS_WINDOW_OPENED,
    SUSPENDED,
    REACTIVATED,
    CLOSED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["commercial_terms_account_pages"];
/// `event.streamId.replace("identity.account-", "")`: the first occurrence
/// anywhere in the stream id is removed, and a stream without it is kept whole.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "commercial-terms",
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
    rejected: "commercial terms account mutation rejected",
    interrupted: "commercial terms account transaction interrupted",
};

/// `identity.account.created`.
pub const CREATED_SQL: &str = r#"INSERT INTO commercial_terms_account_pages (
           account_id,
           name,
           display_name,
           account_type,
           status,
           updated_at
         ) VALUES ($1, $2, $3, $4, 'active', $5)
         ON CONFLICT (account_id) DO UPDATE
         SET name = EXCLUDED.name,
             display_name = EXCLUDED.display_name,
             account_type = EXCLUDED.account_type,
             status = EXCLUDED.status,
             updated_at = EXCLUDED.updated_at"#;

/// `identity.account.profile-updated`, which touches an existing row only.
pub const PROFILE_SQL: &str = r#"UPDATE commercial_terms_account_pages
         SET name = $2,
             display_name = $3,
             updated_at = $4
         WHERE account_id = $1"#;

/// `identity.account.founders-window-opened`, which touches an existing row only.
pub const FOUNDERS_SQL: &str = r#"UPDATE commercial_terms_account_pages
         SET founders_window_started_at = $2,
             founders_window_ends_at = $3,
             updated_at = $4
         WHERE account_id = $1"#;

pub const SUSPENDED_SQL: &str = r#"UPDATE commercial_terms_account_pages
         SET status = 'suspended',
             updated_at = $2
         WHERE account_id = $1"#;

pub const REACTIVATED_SQL: &str = r#"UPDATE commercial_terms_account_pages
         SET status = 'active',
             updated_at = $2
         WHERE account_id = $1"#;

pub const CLOSED_SQL: &str = r#"UPDATE commercial_terms_account_pages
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

/// A fact this port does not write. The incumbent's handlers never throw
/// before their statement; PostgreSQL's rejections quarantine the stream on
/// both sides.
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
}

/// The incumbent's statement for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let recorded = Some(row.recorded_at.clone());
    let account = || Some(row.stream.replacen(ACCOUNT_STREAM_PREFIX, "", 1));
    Ok(Some(match kind {
        CREATED => Statement {
            sql: CREATED_SQL,
            values: vec![
                bind(data, "accountId")?,
                bind(data, "name")?,
                bind(data, "displayName")?,
                bind(data, "accountType")?,
                recorded,
            ],
        },
        PROFILE_UPDATED => Statement {
            sql: PROFILE_SQL,
            values: vec![
                account(),
                bind(data, "name")?,
                bind(data, "displayName")?,
                recorded,
            ],
        },
        FOUNDERS_WINDOW_OPENED => Statement {
            sql: FOUNDERS_SQL,
            values: vec![
                account(),
                bind(data, "betaAccessStartedAt")?,
                bind(data, "foundersWindowEndsAt")?,
                recorded,
            ],
        },
        _ => Statement {
            sql: match kind {
                SUSPENDED => SUSPENDED_SQL,
                REACTIVATED => REACTIVATED_SQL,
                _ => CLOSED_SQL,
            },
            values: vec![account(), recorded],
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
