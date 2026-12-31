//! One bootstrap at a time, whichever runtime runs it.

use crate::{
    Failure, Limits, Note,
    session::{Session, literal},
};
use std::time::Duration;
use tokio::time::{Instant, sleep, timeout};

pub(crate) const NAMESPACE: &str = "chase_sets_schema_bootstrap";
const FIRST_DELAY: Duration = Duration::from_millis(500);
const LONGEST_DELAY: Duration = Duration::from_secs(5);

/// Held by the session, so it ends with it.
pub(crate) struct Lock(Session);

impl Lock {
    pub(crate) async fn acquire(
        url: &str,
        limits: &Limits,
        note: &impl Fn(Note),
    ) -> Result<Self, Failure> {
        let session = Session::open(url)
            .await
            .map_err(|error| Failure::Connection {
                database: "the database with the lock".to_owned(),
                error,
            })?;
        let started = Instant::now();
        let mut delay = FIRST_DELAY;
        let mut attempts = 0;
        let sql = format!(
            "SELECT pg_try_advisory_lock(hashtextextended({} || ':' || current_database(), 0))",
            literal(NAMESPACE)
        );
        loop {
            attempts += 1;
            let is_free = timeout(limits.lock_answer, session.is(&sql))
                .await
                .map_err(|_| Failure::LockAnswer(limits.lock_answer))?
                .map_err(Failure::Lock)?;
            if is_free {
                note(Note::Locked { attempts });
                return Ok(Self(session));
            }
            let waited = started.elapsed();
            let Some(remaining) = limits.lock_wait.checked_sub(waited) else {
                return Err(Failure::Locked { attempts, waited });
            };
            sleep(delay.min(remaining)).await;
            delay = (delay * 2).min(LONGEST_DELAY);
        }
    }

    /// Returns when the lock is gone. It may not be asked again after that.
    pub(crate) async fn lost(&mut self) {
        self.0.ended().await;
    }

    pub(crate) async fn release(self) {
        // The session ends here in any case, and the lock with it.
        let _ = self.0.execute("SELECT pg_advisory_unlock_all()").await;
    }
}
