//! The key of a set or an expansion, which gives it a page address that no other one has:
//! `refuseHeldSetKeys`. Who has the key is looked up and the change is written in one transaction,
//! which has the lease that every creation of such a record takes.

use crate::{
    Refused, Stop,
    command::{Commands, Event, Record, Seen, not_stored},
};
use chase_sets_catalog_set_keys::{BUSY, RECORDS, Reads, held, hold, holders};
use chase_sets_event_store::{
    Param, Pool, Session, StoreError, Stored, Type, column, create_id, read_stream,
};
use serde_json::Value;
use std::time::{Duration, Instant};

/// For the lease. After that a caller is told to try again.
pub const WAIT: Duration = Duration::from_secs(5);
/// For the appends in progress once it has the lease. The incumbent renews its lease and waits as
/// long as they take. The host ends a request after 30 seconds, so a caller is told before that.
const LOOK: Duration = Duration::from_secs(20);
/// Between two looks at a lease someone else has: the first time, and at most.
const PAUSE: (Duration, Duration) = (Duration::from_millis(100), Duration::from_secs(1));

/// An open transaction.
pub struct Open(pub Session);

impl Open {
    pub async fn begin(db: &Pool) -> Result<Self, StoreError> {
        let mut session = db.session().await?;
        session.begin().await?;
        Ok(Self(session))
    }

    /// The next statements wait for a lock as long as any other's do.
    pub async fn no_limit(&mut self) -> Result<(), StoreError> {
        self.0.batch("SET LOCAL lock_timeout TO DEFAULT").await?;
        Ok(())
    }

    /// How long the next statements wait for a lock.
    async fn limit(&mut self, wait: Duration) -> Result<(), StoreError> {
        let limit = format!("SET LOCAL lock_timeout = {}", wait.as_millis());
        self.0.batch(&limit).await?;
        Ok(())
    }
}

impl Reads for Open {
    type Error = StoreError;

    async fn rows(&mut self, sql: &'static str, binds: &[&str]) -> Result<Vec<Value>, StoreError> {
        let binds: Vec<Param<'_>> = binds.iter().map(|bind| (bind as _, Type::TEXT)).collect();
        let rows = self.0.query(sql, &binds).await?;
        rows.iter().map(|row| Ok(column(row, 0)?)).collect()
    }

    async fn batch(&mut self, sql: &'static str) -> Result<(), StoreError> {
        self.0.batch(sql).await?;
        Ok(())
    }

    async fn history(&mut self, record: &str) -> Result<Vec<(String, Value)>, StoreError> {
        let history = read_stream(&mut self.0, &format!("{RECORDS}{record}"), usize::MAX).await?;
        let events = history.into_iter();
        Ok(events.map(|event| (event.kind, event.payload)).collect())
    }
}

/// Takes the lease until the transaction ends. None if others had it for as long as the caller waits.
pub async fn lease(db: &Pool, wait: Duration) -> Result<Option<Open>, StoreError> {
    let holder = create_id("lse");
    let since = Instant::now();
    let mut pause = PAUSE.0;
    loop {
        let left = wait.saturating_sub(since.elapsed());
        if left < Duration::from_millis(1) {
            return Ok(None);
        }
        let mut open = Open::begin(db).await?;
        // Another transaction that has the lease keeps its row locked until it ends.
        open.limit(left).await?;
        match hold(&mut open, &holder).await {
            Ok(true) => return Ok(Some(open)),
            // It has removed what others left behind long ago.
            Ok(false) => open.0.commit().await?,
            Err(StoreError::Conflict) => open.0.rollback().await?,
            Err(error) => return Err(error),
        }
        drop(open);
        tokio::time::sleep(pause.min(left)).await;
        pause = (pause * 2).min(PAUSE.1);
    }
}

/// Carries out a command that gives a record a key, unless another record has its address. That is
/// told before anything the command itself refuses.
pub async fn give<R: Record>(
    commands: &Commands<'_>,
    (stream, id): (&str, &str),
    key: &str,
    decide: impl FnOnce(Option<&R>) -> Result<Event, Refused>,
) -> Result<Value, Stop> {
    let open = lease(commands.db, WAIT).await?;
    let mut open = open.ok_or_else(|| Refused(BUSY.into()))?;
    match write(commands, &mut open, (stream, id), key, decide).await {
        Ok((seen, stored)) => {
            let ended = open.0.commit().await;
            ended.map_err(|error| not_stored(error.into()))?;
            commands.changed(id, seen, &stored)
        }
        Err(stop) => {
            // A connection that cannot roll back is closed, which does.
            let _ = open.0.rollback().await;
            Err(stop)
        }
    }
}

async fn write<R: Record>(
    commands: &Commands<'_>,
    open: &mut Open,
    (stream, id): (&str, &str),
    key: &str,
    decide: impl FnOnce(Option<&R>) -> Result<Event, Refused>,
) -> Result<(Seen<R>, Vec<Stored>), Stop> {
    open.limit(LOOK).await?;
    let holders = match holders(open, key, id).await {
        Err(StoreError::Conflict) => return Err(Refused(BUSY.into()).into()),
        holders => holders?,
    };
    if let Some(holder) = holders.first() {
        return Err(Refused(held(key, holder)).into());
    }
    open.no_limit().await?;
    // The record may have changed while someone else had the lease.
    let seen = Seen::on(&mut open.0, stream).await?;
    let event = decide(seen.now.as_ref())?;
    let stored = commands.append_on(&mut open.0, stream, seen.version, [event]);
    let stored = stored.await?;
    Ok((seen, stored))
}
