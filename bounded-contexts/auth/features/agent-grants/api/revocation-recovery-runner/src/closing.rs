//! Closing a key that other stores read, in each of them, before its owner may change what it stands for
//! (`driveClosure` of event-core-postgres/configuration-epoch.ts).
use crate::{
    Refused,
    epoch::{self, Consumer, Entry, Guard, Journal, Source},
};
use chase_sets_projection_runner::postgres::{Error, Handler, steps::Steps};
use std::future::Future;

/// The one store that can be asked to close a key.
pub const MARKETPLACE: &str = "marketplace";

/// Where the steps that end something run: in a job's pass, or for a request.
pub trait Runs {
    /// One transaction on `context`, committed only when its work succeeds. After an error it may have
    /// been committed all the same, so the work must be safe to repeat.
    fn on<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> impl Future<Output = Result<T, Error>>;

    /// Whether there is time for another step.
    fn has_time(&self) -> bool;
}

impl Runs for Steps<'_> {
    async fn on<T>(
        &mut self,
        context: &'static str,
        work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        Steps::on(self, context, work).await
    }

    fn has_time(&self) -> bool {
        self.elapsed() < crate::postgres::ENDING
    }
}

/// The store that owns a key.
#[derive(Debug, Clone, Copy)]
pub struct Home {
    /// The context whose database it is.
    pub context: &'static str,
    /// What it has to call itself, if that is settled.
    pub store: Option<&'static str>,
}

// The configuration journals, which every store keeps alike.
pub(crate) const LOCK_KEY: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
pub(crate) const STORE: &str =
    "SELECT store_id, incarnation FROM event_configuration_store_identity WHERE singleton = true";
pub(crate) const HEAD: &str =
    "SELECT sequence, digest FROM event_configuration_journal_heads WHERE role = $1 AND key = $2";
/// The record as the text its digest covers.
pub(crate) const ENTRIES: &str = "SELECT sequence, record::text, digest FROM event_configuration_guard_history WHERE role = $1 AND key = $2 ORDER BY event_configuration_guard_history.sequence";
pub(crate) const ADD_ENTRY: &str = "INSERT INTO event_configuration_guard_history (role, key, sequence, record, digest) VALUES ($1, $2, $3, $4::text::json, $5)";
pub(crate) const MOVE_HEAD: &str = "INSERT INTO event_configuration_journal_heads (role, key, sequence, digest) VALUES ($1, $2, $3, $4) ON CONFLICT (role, key) DO UPDATE SET sequence = EXCLUDED.sequence, digest = EXCLUDED.digest";
/// The journal of the store that owns a key, and that of one that reads it.
const SOURCE: &str = "source";
const CONSUMER: &str = "consumer";

/// Has every store that reads the key close it (`driveClosure`). One that cannot be reached leaves it
/// closing, and the answer is false. `may` is asked before each of them.
pub async fn close<S: Runs, E: From<Error>>(
    steps: &mut S,
    home: Home,
    key: &str,
    closing: &Source,
    may: impl Fn(&S) -> Result<(), E>,
) -> Result<bool, E> {
    let guard = closing.guard();
    for consumer in closing.pending() {
        may(steps)?;
        // No other store can be asked.
        let closed = if consumer.store == MARKETPLACE {
            steps
                .on(MARKETPLACE, async |handler: &mut Handler<'_>| {
                    close_there(handler, key, consumer, &guard).await
                })
                .await
        } else {
            Err(Error::Session)
        };
        if let Err(error) = closed {
            if matches!(error, Error::Lease | Error::Drain) {
                return Err(error.into());
            }
            steps
                .on(home.context, async |handler: &mut Handler<'_>| {
                    block(handler, home, key, closing, consumer).await
                })
                .await?;
            return Ok(false);
        }
        steps
            .on(home.context, async |handler: &mut Handler<'_>| {
                receive(handler, home, key, closing, consumer).await
            })
            .await?;
    }
    Ok(true)
}

/// In the store that reads the key: it accepts nothing of the closing epoch any more
/// (`closeConsumer`).
async fn close_there(
    handler: &mut Handler<'_>,
    key: &str,
    consumer: &Consumer,
    guard: &Guard,
) -> Result<(), Error> {
    lock_key(handler, key).await?;
    // Not a store that took the place of the one that read the key.
    if store(handler).await?.as_ref() != Some(consumer) {
        return Err(Refused.into());
    }
    let mut journal = journal(handler, CONSUMER, key).await?;
    let last = Guard::read(&journal)?;
    if last.as_ref() == Some(guard) {
        return Ok(());
    }
    if !guard.follows(last.as_ref()) {
        return Err(Refused.into());
    }
    let entry = journal.add(guard.record())?;
    keep(handler, CONSUMER, key, &entry).await
}

/// Records that a store closed the key, unless another worker did or went on.
async fn receive(
    handler: &mut Handler<'_>,
    home: Home,
    key: &str,
    closing: &Source,
    consumer: &Consumer,
) -> Result<(), Error> {
    lock_key(handler, key).await?;
    let (mut journal, source) = source(handler, home, key).await?;
    if source.closes(closing) && source.pending().contains(&consumer) {
        let record = source.receipt_record(consumer);
        extend(handler, key, &mut journal, &source, record).await?;
    }
    Ok(())
}

/// Records which store keeps the key closing, once.
async fn block(
    handler: &mut Handler<'_>,
    home: Home,
    key: &str,
    closing: &Source,
    consumer: &Consumer,
) -> Result<(), Error> {
    lock_key(handler, key).await?;
    let (mut journal, source) = source(handler, home, key).await?;
    let reason = format!("consumer {} closure unavailable", consumer.store);
    if source.closes(closing) && !source.blocked_by(&reason) {
        let record = epoch::blocked_record(&reason);
        extend(handler, key, &mut journal, &source, record).await?;
    }
    Ok(())
}

/// Whoever changes how a key stands holds this to the end of the transaction.
pub async fn lock_key(handler: &Handler<'_>, key: &str) -> Result<(), Error> {
    let lock = handler.prepare(LOCK_KEY).await?;
    handler.query(&lock, &[&key]).await.map(drop)
}

/// How a key stands in the journal of the store that owns it.
pub async fn source(
    handler: &Handler<'_>,
    home: Home,
    key: &str,
) -> Result<(Journal, Source), Error> {
    let identity = store(handler).await?;
    let identity = identity.filter(|found| home.store.is_none_or(|name| found.store == name));
    let journal = journal(handler, SOURCE, key).await?;
    let source = Source::read(&journal, &identity.ok_or(Refused)?.incarnation)?;
    Ok((journal, source))
}

/// Adds a record to the owner's journal of the key, if it follows from `source`.
pub async fn extend(
    handler: &Handler<'_>,
    key: &str,
    journal: &mut Journal,
    source: &Source,
    record: String,
) -> Result<Source, Error> {
    let entry = journal.add(record)?;
    let source = source.after(journal)?;
    keep(handler, SOURCE, key, &entry).await?;
    Ok(source)
}

/// What the store calls itself.
async fn store(handler: &Handler<'_>) -> Result<Option<Consumer>, Error> {
    let store = handler.prepare(STORE).await?;
    let rows = handler.query(&store, &[]).await?;
    let store = rows.first().map(|row| {
        Ok(Consumer {
            store: stored(row.try_get(0))?,
            incarnation: stored(row.try_get(1))?,
        })
    });
    store.transpose()
}

async fn journal(handler: &Handler<'_>, role: &str, key: &str) -> Result<Journal, Error> {
    let head = handler.prepare(HEAD).await?;
    let head = handler.query(&head, &[&role, &key]).await?;
    let head = head.first().map(|row| {
        let (sequence, digest) = (stored(row.try_get(0))?, stored(row.try_get(1))?);
        Ok::<(i64, String), Error>((sequence, digest))
    });
    let entries = handler.prepare(ENTRIES).await?;
    let entries = handler.query(&entries, &[&role, &key]).await?;
    let entries = entries
        .iter()
        .map(|row| {
            Ok(Entry {
                sequence: stored(row.try_get(0))?,
                record: stored(row.try_get(1))?,
                digest: stored(row.try_get(2))?,
            })
        })
        .collect::<Result<Vec<_>, Error>>()?;
    Ok(Journal::read(head.transpose()?, &entries)?)
}

async fn keep(handler: &Handler<'_>, role: &str, key: &str, entry: &Entry) -> Result<(), Error> {
    let Entry {
        sequence,
        record,
        digest,
    } = entry;
    let add = handler.prepare(ADD_ENTRY).await?;
    handler
        .execute(&add, &[&role, &key, sequence, record, digest])
        .await?;
    let head = handler.prepare(MOVE_HEAD).await?;
    handler
        .execute(&head, &[&role, &key, sequence, digest])
        .await
        .map(drop)
}

/// A column, which must hold what the incumbent stores there.
pub(crate) fn stored<T, E>(column: Result<T, E>) -> Result<T, Error> {
    column.map_err(|_| Error::State)
}
