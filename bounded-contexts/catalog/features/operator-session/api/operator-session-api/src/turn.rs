//! `withOperatorSessionBackend`: one request at a time for each lock, whichever process has it.

use crate::Refused;
use chase_sets_event_store::{DbError, Pool, Session, column};
use std::time::Duration;
use tokio::time::{sleep, timeout};

/// How long a request waits for its turn, and for a body to end.
pub const PATIENCE: Duration = Duration::from_secs(5);
const AGAIN: Duration = Duration::from_millis(20);
/// Of whoever makes, looks at or ends a grant.
pub const GRANTS: &str = "SELECT pg_try_advisory_xact_lock(84518450::bigint) AS locked";
/// Of whoever keeps what the extension saw.
pub const WRITES: &str = "SELECT pg_try_advisory_xact_lock(84518451::bigint) AS locked";

/// A transaction that has the lock, which ends with it. Each try is a transaction of its own, so whoever
/// waits holds no connection of the pooler's in between.
pub async fn taken(db: &Pool, lock: &str) -> Result<Session, Refused> {
    let taking = async {
        let mut session = db.session().await?;
        loop {
            session.begin().await?;
            let rows = session.query(lock, &[]).await?;
            if column(rows.first().ok_or(DbError::Column)?, 0)? {
                return Ok(session);
            }
            session.rollback().await?;
            sleep(AGAIN).await;
        }
    };
    match timeout(PATIENCE, taking).await {
        Ok(taken) => taken.map_err(lost),
        Err(_) => Err(Refused::unavailable("no turn in time")),
    }
}

/// The transaction is dropped with its session, so nothing of it stays unless its commit was sent.
pub fn lost(why: DbError) -> Refused {
    Refused::unavailable(&why.to_string())
}
