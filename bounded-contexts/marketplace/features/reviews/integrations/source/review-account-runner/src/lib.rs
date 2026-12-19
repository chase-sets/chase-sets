//! The leased Marketplace review account source replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each stored Identity account fact becomes the one statement of
//! the incumbent `buildReviewAccountProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod slug;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "marketplace.review-account-source-projection";
pub const PROJECTION: &str = "marketplace-review-account-source-projection";
pub const CHECKPOINT: &str = "marketplace-review-account-source-projection:identity:v1";
pub const LEASE: &str = "projection-group:marketplace.marketplace-review-account-source-projection";
pub const CREATED: &str = "identity.account.created";
pub const PROFILE_UPDATED: &str = "identity.account.profile-updated";
pub const SUSPENDED: &str = "identity.account.suspended";
pub const REACTIVATED: &str = "identity.account.reactivated";
pub const CLOSED: &str = "identity.account.closed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 5] = [CREATED, PROFILE_UPDATED, SUSPENDED, REACTIVATED, CLOSED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["marketplace_review_account_sources"];
/// `extractIdFromStreamId(event.streamId, "identity.account-")`.
pub const ACCOUNT_STREAM_PREFIX: &str = "identity.account-";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "identity",
    target: "marketplace",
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
    rejected: "review account source mutation rejected",
    interrupted: "review account source transaction interrupted",
};

/// `identity.account.created`.
pub const CREATED_SQL: &str = r#"INSERT INTO marketplace_review_account_sources (
           account_id,
           display_name,
           slug,
           status,
           updated_at
         ) VALUES ($1, $2, $3, 'active', $4)
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           slug = EXCLUDED.slug,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at"#;

/// `identity.account.profile-updated`, which keeps a known status.
pub const PROFILE_SQL: &str = r#"INSERT INTO marketplace_review_account_sources (
           account_id,
           display_name,
           slug,
           status,
           updated_at
         ) VALUES (
           $1,
           $2,
           $3,
           COALESCE((SELECT status FROM marketplace_review_account_sources WHERE account_id = $1), 'active'),
           $4
         )
         ON CONFLICT (account_id) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           slug = EXCLUDED.slug,
           updated_at = EXCLUDED.updated_at"#;

pub const SUSPENDED_SQL: &str = r#"UPDATE marketplace_review_account_sources
         SET status = 'suspended',
             updated_at = $2
         WHERE account_id = $1"#;

pub const REACTIVATED_SQL: &str = r#"UPDATE marketplace_review_account_sources
         SET status = 'active',
             updated_at = $2
         WHERE account_id = $1"#;

pub const CLOSED_SQL: &str = r#"UPDATE marketplace_review_account_sources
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
    /// The handler throws: a stream id without the account prefix, or a
    /// display name or account id that is not a string (`createSlugBase`
    /// calls `normalize`, which only a string has). Its strict-per-stream
    /// policy quarantines the stream, and so does this port.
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
        CREATED => {
            // createReviewAccountSlug(displayName, accountId) slugs the name first.
            let display = text(data, "displayName")?;
            let account = text(data, "accountId")?;
            let slug = slug::account(display, account);
            Statement {
                sql: CREATED_SQL,
                values: vec![
                    Some(account.to_owned()),
                    Some(display.to_owned()),
                    Some(slug),
                    recorded,
                ],
            }
        }
        PROFILE_UPDATED => {
            // The stream's account id is read before the name.
            let account = stream_account()?;
            let display = text(data, "displayName")?;
            let slug = slug::account(display, &account);
            Statement {
                sql: PROFILE_SQL,
                values: vec![
                    Some(account),
                    Some(display.to_owned()),
                    Some(slug),
                    recorded,
                ],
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

/// A payload member the incumbent slugs, which must be a string.
fn text<'a>(data: &'a Map<String, Value>, name: &'static str) -> Result<&'a str, Stop> {
    data.get(name)
        .and_then(Value::as_str)
        .ok_or(Stop::Poison(name))
}
