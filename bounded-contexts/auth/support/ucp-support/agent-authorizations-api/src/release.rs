//! What a release asks before it goes on: whether revocations of agents' grants are turned on, and how long the oldest
//! one that is not finished has waited. It changes nothing.

use crate::{grants::now_ms, revocation};
use chase_sets_auth_revocation_recovery_runner::{self as recovery, Phase, RELEASE};
use chase_sets_event_store::{
    DbError, Param, Pool, Session, StoreError, Type, column, read_to_head,
};
use chase_sets_projection_runner::time::{Parsed, parse};
use serde_json::{Value, json};

/// Waits for a turning on that is under way.
pub const TURN: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const ONLY_READS: &str = "SET TRANSACTION READ ONLY; SET LOCAL statement_timeout = '10s'";
pub const UNFINISHED: &str =
    "SELECT count(*) AS count FROM identity_agent_grant_revocation_work WHERE completed = false";
pub const OLDEST: &str = "SELECT account_id, grant_id FROM identity_agent_grant_revocation_work
       WHERE completed = false ORDER BY position LIMIT 1";
/// The event a revocation begins with, and when it was stored, in milliseconds.
const FIRST: &str =
    "SELECT stream_version, event_type, floor(extract(epoch FROM recorded_at) * 1000)::bigint
       FROM event_store_events WHERE stream_id = $1 AND stream_version >= 1 ORDER BY stream_version LIMIT 1";

/// Why nothing can be told.
#[derive(Debug, PartialEq)]
pub enum Untold {
    /// What is stored does not prove that revocations were turned on.
    Unproven,
    Db(DbError),
    /// The stored history cannot be read whole.
    Unread,
}

impl From<DbError> for Untold {
    fn from(error: DbError) -> Self {
        Self::Db(error)
    }
}

impl From<StoreError> for Untold {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Db(error) => Self::Db(error),
            _ => Self::Unread,
        }
    }
}

/// The oldest revocation that is not finished.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Oldest {
    Admitted(i64),
    /// Recovery has not come to it yet.
    NotAdmitted,
    Unreadable,
}

/// `revocationBacklogAge`
fn age(now: i64, oldest: Option<Oldest>, turned_on: Option<i64>) -> (Option<i64>, Value) {
    let (since, source) = match oldest {
        None => return (None, Value::Null),
        Some(Oldest::Admitted(at)) => (Some(at), "admission"),
        Some(Oldest::NotAdmitted) => (turned_on, "activation"),
        Some(Oldest::Unreadable) => (None, "unknown"),
    };
    match since {
        Some(since) => (Some(now - since), json!(source)),
        None => (None, json!("unknown")),
    }
}

/// `readAgentGrantRevocationStatus`
pub async fn status(identity: &Pool) -> Result<Value, Untold> {
    let mut session = identity.session().await?;
    session.begin().await?;
    session.batch(ONLY_READS).await?;
    let told = read(&mut session).await?;
    session.commit().await?;
    Ok(told)
}

async fn read(session: &mut Session) -> Result<Value, Untold> {
    session.query(TURN, &[(&RELEASE, Type::TEXT)]).await?;
    let release = read_to_head(session, RELEASE, revocation::MOST).await?;
    let history: Vec<_> = release.iter().cloned().map(revocation::stored).collect();
    let is_on = recovery::activated(&history).map_err(|_| Untold::Unproven)?;
    let turned_on = release.first().filter(|_| is_on);

    let rows = session.query(UNFINISHED, &[]).await?;
    let count: i64 = rows.first().map_or(Ok(0), |row| column(row, 0))?;
    let rows = session.query(OLDEST, &[]).await?;
    let oldest = match rows.first() {
        None => None,
        Some(row) => {
            let stream = revocation::owner(column(row, 0)?, column(row, 1)?);
            let own: [Param<'_>; 1] = [(&stream, Type::TEXT)];
            let rows = session.query(FIRST, &own).await?;
            Some(match rows.first() {
                None => Oldest::NotAdmitted,
                Some(row) => {
                    let (version, kind): (i64, &str) = (column(row, 0)?, column(row, 1)?);
                    match version == 1 && kind == Phase::Admitted.kind() {
                        true => Oldest::Admitted(column(row, 2)?),
                        false => Oldest::Unreadable,
                    }
                }
            })
        }
    };
    let since = turned_on.and_then(|of| match parse(&of.recorded_at) {
        Parsed::Ms(at) => Some(at),
        _ => None,
    });
    let (oldest_age, source) = age(now_ms(), oldest, since);
    Ok(json!({
        "state": if is_on { "activated" } else { "dormant" },
        "proof": turned_on.map(|of| &of.event.payload["proof"]),
        "activation": turned_on.map(|of| json!({
            "eventId": of.event.id,
            "streamVersion": of.event.version,
            "recordedAt": of.recorded_at,
            "proofDigest": of.event.payload["proofDigest"],
        })),
        "nonterminal": { "count": count, "oldestAgeMs": oldest_age, "oldestSource": source },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_revocation_waits_since_it_was_admitted_or_else_since_they_were_turned_on() {
        let told = |oldest, turned_on| {
            let (age, source) = age(1_000, oldest, turned_on);
            (age, source.as_str().map(str::to_owned))
        };
        let source = |name: &str| Some(name.to_owned());
        assert_eq!(told(None, Some(1)), (None, None));
        let admitted = Some(Oldest::Admitted(400));
        assert_eq!(told(admitted, Some(1)), (Some(600), source("admission")));
        // The clock of the one that asks can be behind.
        let later = Some(Oldest::Admitted(1_200));
        assert_eq!(told(later, None), (Some(-200), source("admission")));
        let waits = Some(Oldest::NotAdmitted);
        assert_eq!(told(waits, Some(100)), (Some(900), source("activation")));
        assert_eq!(told(waits, None), (None, source("unknown")));
        let damaged = Some(Oldest::Unreadable);
        assert_eq!(told(damaged, Some(100)), (None, source("unknown")));
    }
}
