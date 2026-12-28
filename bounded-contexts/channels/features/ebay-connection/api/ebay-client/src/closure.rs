//! The closure every change of a Connection goes through
//! (`createConnectionEpochs().transaction`). Marketplace may hold a grant to write
//! for a Connection as it last saw it, so a change first ends that grant: this side
//! commits that the Connection is closing, Marketplace records that it is closed and
//! this side keeps a receipt of that. Only then does the change commit, and with it
//! the epoch that follows.
//!
//! Each side keeps its records in a journal whose digests are chained. The whole
//! journal is read and checked before anything is added to it.
use crate::postgres::CHANNELS;
use chase_sets_channels_connection_runner::CONNECTED;
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, steps::Steps},
};
use ring::digest;
use serde::{Deserialize, Serialize};
use std::fmt::Write;

/// The only store a Connection's grants are given to. The host names its database
/// (`contexts::keep`), and a change that has to ask it cannot commit without.
pub const MARKETPLACE: &str = "marketplace";

/// `Number.MAX_SAFE_INTEGER`, which no counter may reach.
const COUNTER_LIMIT: u64 = (1 << 53) - 1;

pub(crate) const IDENTIFY: &str = "INSERT INTO event_configuration_store_identity (singleton, store_id, incarnation) VALUES (true, 'channels', gen_random_uuid()::text) ON CONFLICT DO NOTHING";
pub(crate) const IDENTITY: &str =
    "SELECT store_id, incarnation FROM event_configuration_store_identity WHERE singleton = true";
pub(crate) const LOCK: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
pub(crate) const STREAM: &str = "SELECT stream_id FROM event_store_streams WHERE stream_id = $1";
pub(crate) const CREATION: &str = "SELECT event_type, stream_version FROM event_store_events WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
pub(crate) const HEAD: &str = "SELECT sequence::text, digest FROM event_configuration_journal_heads WHERE role = $1 AND key = $2";
/// A record's digest is over the very text its `json` column keeps.
pub(crate) const RECORDS: &str = "SELECT sequence::text, record::text, digest FROM event_configuration_guard_history WHERE role = $1 AND key = $2 ORDER BY event_configuration_guard_history.sequence";
pub(crate) const RECORD: &str = "INSERT INTO event_configuration_guard_history (role, key, sequence, record, digest) VALUES ($1, $2, $3, $4::text::json, $5)";
pub(crate) const MOVE_HEAD: &str = "INSERT INTO event_configuration_journal_heads (role, key, sequence, digest) VALUES ($1, $2, $3, $4) ON CONFLICT (role, key) DO UPDATE SET sequence = EXCLUDED.sequence, digest = EXCLUDED.digest";

/// What came of a change. Unless it was kept, nothing of its work is, the Connections
/// stay closing, and the next change goes on from there.
pub enum Change<T> {
    Kept(T),
    /// A grant could not be ended for now.
    Waits,
    /// A grant cannot be ended by trying again (`permanent`): this release knows no way
    /// to its store, or that store is another one or its journal does not fit.
    Broken,
}

/// Commits `work`, which changes `connections`, together with their closure. None when
/// a grant could not be ended.
pub async fn change<T>(
    steps: &mut Steps<'_>,
    connections: &[String],
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
) -> Result<Option<T>, Error> {
    Ok(match attempt(steps, connections, work).await? {
        Change::Kept(value) => Some(value),
        Change::Waits | Change::Broken => None,
    })
}

/// `change`, for a caller that treats a change that waits differently from one that
/// somebody must repair.
pub async fn attempt<T>(
    steps: &mut Steps<'_>,
    connections: &[String],
    work: impl AsyncFnOnce(&mut Handler<'_>) -> Result<T, Error>,
) -> Result<Change<T>, Error> {
    let mut connections = connections.to_vec();
    js::sort(&mut connections);
    connections.dedup();
    let mut work = Some(work);
    // The first try may find grants to end, and the second finds them ended.
    for _ in 0..2 {
        let closed = steps
            .on(CHANNELS, async |handler: &mut Handler<'_>| {
                let waiting = close(handler, &connections).await?;
                if !waiting.is_empty() {
                    return Ok(Err(waiting));
                }
                let work = work.take().ok_or(Error::State)?;
                Ok(Ok(work(handler).await?))
            })
            .await?;
        let waiting = match closed {
            Ok(value) => return Ok(Change::Kept(value)),
            Err(waiting) => waiting,
        };
        for key in &waiting {
            match end_grants(steps, key).await? {
                Grants::Ended => {}
                Grants::Wait => return Ok(Change::Waits),
                Grants::Broken => return Ok(Change::Broken),
            }
        }
    }
    Ok(Change::Waits)
}

/// How far the grants for a closing Connection are ended.
enum Grants {
    Ended,
    Wait,
    Broken,
}

/// Locks each Connection that has a history and writes its closure. When one still
/// has a grant to end, only that it is closing is written, and those like it are
/// returned.
async fn close(handler: &Handler<'_>, connections: &[String]) -> Result<Vec<String>, Error> {
    handler.run(IDENTIFY, &[]).await?;
    let mut sources = Vec::with_capacity(connections.len());
    for connection in connections {
        let key = format!("connection/{connection}");
        handler.rows(LOCK, &[&key]).await?;
        let stream = format!("channels.connection-{connection}");
        if !handler.rows(STREAM, &[&stream]).await?.is_empty() {
            sources.push(Source::read(handler, &key).await?);
        }
    }
    let waits = sources.iter().any(|source| source.epoch.waits());
    let mut waiting = Vec::new();
    for mut source in sources {
        if source.epoch.waits() != waits {
            continue;
        }
        if !source.epoch.closing {
            source.add(handler, source.epoch.begin()).await?;
        }
        if waits {
            waiting.push(source.journal.key);
        } else {
            source.add(handler, source.epoch.finish()).await?;
        }
    }
    Ok(waiting)
}

/// Has each store that has not answered a closing yet end its grants, and keeps its
/// receipt (`driveClosure`). A store that is asked twice answers the same.
async fn end_grants(steps: &mut Steps<'_>, key: &str) -> Result<Grants, Error> {
    let read = async |handler: &mut Handler<'_>| Source::locked(handler, key).await;
    let asked = steps.on(CHANNELS, read).await?.epoch;
    if !asked.closing {
        // Another writer has finished it since.
        return Ok(Grants::Ended);
    }
    let guard = asked.guard();
    for consumer in asked.unanswered() {
        let answered = async {
            if consumer.store_id != MARKETPLACE {
                return Err(Error::Handler);
            }
            let end = async |handler: &mut Handler<'_>| end(handler, key, consumer, &guard).await;
            steps.on(MARKETPLACE, end).await?;
            let keep = async |handler: &mut Handler<'_>| {
                let mut source = Source::locked(handler, key).await?;
                let same = source.epoch.still(&asked);
                if same && !source.epoch.receipts.contains(consumer) {
                    source.add(handler, asked.receipt(consumer)).await?;
                }
                Ok(same)
            };
            steps.on(CHANNELS, keep).await
        };
        match answered.await {
            Ok(true) => {}
            Ok(false) => return Ok(Grants::Ended),
            Err(ends @ (Error::Lease | Error::Drain)) => return Err(ends),
            Err(error) => {
                let block = async |handler: &mut Handler<'_>| {
                    let mut source = Source::locked(handler, key).await?;
                    let still = source.epoch.still(&asked);
                    if still && !source.epoch.blocked {
                        let reason = format!("consumer {} closure unavailable", consumer.store_id);
                        source.add(handler, Record::Blocked { reason }).await?;
                    }
                    Ok(still)
                };
                let still = steps.on(CHANNELS, block).await?;
                // Once another writer has finished this closing, its records no longer
                // fit this attempt.
                return Ok(match still && error == Error::Handler {
                    true => Grants::Broken,
                    false => Grants::Wait,
                });
            }
        }
    }
    Ok(Grants::Ended)
}

/// The store's part: from here it takes no grant for the key that is of `guard`'s
/// epoch or an earlier one (`closeConsumer`).
async fn end(
    handler: &Handler<'_>,
    key: &str,
    consumer: &Consumer,
    guard: &Guard,
) -> Result<(), Error> {
    handler.rows(LOCK, &[&key]).await?;
    if identity(handler).await? != *consumer {
        return Err(Error::Handler);
    }
    let (mut journal, records) = Journal::read(handler, "consumer", key).await?;
    let last = closed_through(&records).ok_or(Error::Handler)?;
    if last == Some(guard) {
        return Ok(());
    }
    if !guard.follows(last) {
        return Err(Error::Handler);
    }
    let guard = guard.clone();
    journal.add(handler, &Record::ClosedThrough { guard }).await
}

/// One store as it was set up: a copy restored elsewhere is another incarnation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Consumer {
    pub store_id: String,
    pub incarnation: String,
}

impl Consumer {
    fn usable(&self) -> bool {
        usable(&self.store_id) && usable(&self.incarnation)
    }
}

/// How far a store has closed a key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Guard {
    pub source_incarnation: String,
    pub key_creation_epoch: u64,
    pub closed_through_epoch: u64,
    pub topology_revision: u64,
}

impl Guard {
    /// Whether it may be recorded after `last`.
    pub fn follows(&self, last: Option<&Self>) -> bool {
        usable(&self.source_incarnation)
            && self.closed_through_epoch < COUNTER_LIMIT
            && self.topology_revision < COUNTER_LIMIT
            && self.key_creation_epoch <= self.closed_through_epoch
            && last.is_none_or(|last| {
                self.source_incarnation == last.source_incarnation
                    && self.key_creation_epoch == last.key_creation_epoch
                    && self.closed_through_epoch > last.closed_through_epoch
                    && self.topology_revision >= last.topology_revision
            })
    }
}

/// The last guard of a store's journal, if it has any. None for a journal that is not
/// what the incumbent writes (`consumerState`).
pub(crate) fn closed_through(records: &[Record]) -> Option<Option<&Guard>> {
    let mut last = None;
    for record in records {
        match record {
            Record::ClosedThrough { guard } if guard.follows(last) => last = Some(guard),
            _ => return None,
        }
    }
    Some(last)
}

/// What a journal holds. Its fields are in the order the incumbent writes them in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Record {
    Created {
        source_incarnation: String,
        key_creation_epoch: u64,
    },
    Registered {
        consumer: Consumer,
    },
    Retired {
        consumer: Consumer,
    },
    Closing {
        epoch: u64,
        topology_revision: u64,
    },
    Receipt {
        epoch: u64,
        topology_revision: u64,
        consumer: Consumer,
    },
    Blocked {
        reason: String,
    },
    Applied {
        epoch: u64,
        topology_revision: u64,
    },
    /// The only record of a store that was given grants.
    ClosedThrough {
        guard: Guard,
    },
}

/// Which grants for a Connection are good, as its journal tells it
/// (`replayConfigurationEpoch`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Epoch {
    source: String,
    created: u64,
    at: u64,
    topology: u64,
    consumers: Vec<Consumer>,
    pub closing: bool,
    pub receipts: Vec<Consumer>,
    pub blocked: bool,
}

impl Epoch {
    pub fn created(source: &str, epoch: u64) -> Option<Self> {
        (usable(source) && epoch < COUNTER_LIMIT).then(|| Self {
            source: source.to_owned(),
            created: epoch,
            at: epoch,
            topology: 0,
            consumers: Vec::new(),
            closing: false,
            receipts: Vec::new(),
            blocked: false,
        })
    }

    /// Takes the next record. None for one that cannot come next.
    pub fn apply(&mut self, record: &Record) -> Option<()> {
        let now = (self.at, self.topology);
        match record {
            Record::Registered { consumer }
                if !self.closing
                    && consumer.usable()
                    && self
                        .consumers
                        .iter()
                        .all(|c| c.store_id != consumer.store_id) =>
            {
                self.topology += 1;
                self.consumers.push(consumer.clone());
            }
            Record::Retired { consumer } if !self.closing && self.consumers.contains(consumer) => {
                self.topology += 1;
                self.consumers.retain(|c| c != consumer);
            }
            Record::Closing {
                epoch,
                topology_revision,
            } if !self.closing && (*epoch, *topology_revision) == now => self.closing = true,
            Record::Receipt {
                epoch,
                topology_revision,
                consumer,
            } if self.closing
                && (*epoch, *topology_revision) == now
                && self.unanswered().any(|c| c == consumer) =>
            {
                self.receipts.push(consumer.clone());
            }
            Record::Blocked { reason } if self.closing && usable(reason) => self.blocked = true,
            Record::Applied {
                epoch,
                topology_revision,
            } if self.closing && (*epoch, *topology_revision) == now && !self.waits() => {
                self.at += 1;
                self.closing = false;
                self.receipts.clear();
                self.blocked = false;
            }
            _ => return None,
        }
        (self.at < COUNTER_LIMIT && self.topology < COUNTER_LIMIT).then_some(())
    }

    /// The stores whose grants this closing, or the next one, still has to end.
    pub fn unanswered(&self) -> impl Iterator<Item = &Consumer> {
        let answered = &self.receipts;
        self.consumers.iter().filter(|c| !answered.contains(c))
    }

    pub fn waits(&self) -> bool {
        self.unanswered().next().is_some()
    }

    /// Whether it is still the closing that `asked` was.
    fn still(&self, asked: &Self) -> bool {
        self.closing && (self.at, self.topology) == (asked.at, asked.topology)
    }

    pub fn begin(&self) -> Record {
        Record::Closing {
            epoch: self.at,
            topology_revision: self.topology,
        }
    }

    pub fn finish(&self) -> Record {
        Record::Applied {
            epoch: self.at,
            topology_revision: self.topology,
        }
    }

    pub fn receipt(&self, consumer: &Consumer) -> Record {
        Record::Receipt {
            epoch: self.at,
            topology_revision: self.topology,
            consumer: consumer.clone(),
        }
    }

    pub fn guard(&self) -> Guard {
        Guard {
            source_incarnation: self.source.clone(),
            key_creation_epoch: self.created,
            closed_through_epoch: self.at,
            topology_revision: self.topology,
        }
    }
}

/// `assertConfigurationText`.
fn usable(text: &str) -> bool {
    (1..=512).contains(&js::length(text)) && !text.contains('\0')
}

/// A Connection's own side of its closure, read under its lock.
struct Source {
    journal: Journal,
    epoch: Epoch,
}

impl Source {
    async fn locked(handler: &Handler<'_>, key: &str) -> Result<Self, Error> {
        handler.rows(LOCK, &[&key]).await?;
        Self::read(handler, key).await
    }

    async fn read(handler: &Handler<'_>, key: &str) -> Result<Self, Error> {
        let (journal, records) = Journal::read(handler, "source", key).await?;
        let here = identity(handler).await?.incarnation;
        let (created, rest) = match records.split_first() {
            Some((first @ Record::Created { .. }, rest)) => (first.clone(), rest),
            // Its Connection is older than its journal, which goes without this record.
            _ => (creation(handler, key, &here).await?, &records[..]),
        };
        let mut epoch = match created {
            Record::Created {
                source_incarnation,
                key_creation_epoch,
            } if source_incarnation == here => Epoch::created(&here, key_creation_epoch),
            _ => None,
        }
        .ok_or(Error::Handler)?;
        for record in rest {
            epoch.apply(record).ok_or(Error::Handler)?;
        }
        Ok(Self { journal, epoch })
    }

    async fn add(&mut self, handler: &Handler<'_>, record: Record) -> Result<(), Error> {
        self.epoch.apply(&record).ok_or(Error::Handler)?;
        self.journal.add(handler, &record).await
    }
}

/// What the journal of a key would begin with, for a Connection whose history begins
/// with the connecting (`readCanonicalCreation`).
async fn creation(handler: &Handler<'_>, key: &str, here: &str) -> Result<Record, Error> {
    let id = key.strip_prefix("connection/").ok_or(Error::State)?;
    let stream = format!("channels.connection-{id}");
    let rows = handler.rows(CREATION, &[&stream]).await?;
    let first = rows.first().ok_or(Error::Handler)?;
    let kind: String = first.try_get(0).map_err(|_| Error::State)?;
    let version: i64 = first.try_get(1).map_err(|_| Error::State)?;
    (kind == CONNECTED && version == 1)
        .then(|| Record::Created {
            source_incarnation: here.to_owned(),
            key_creation_epoch: 0,
        })
        .ok_or(Error::Handler)
}

async fn identity(handler: &Handler<'_>) -> Result<Consumer, Error> {
    let rows = handler.rows(IDENTITY, &[]).await?;
    let row = rows.first().ok_or(Error::Handler)?;
    let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
    let identity = Consumer {
        store_id: text(0)?,
        incarnation: text(1)?,
    };
    identity.usable().then_some(identity).ok_or(Error::Handler)
}

/// One side's records for a key, as far as it takes to add the next.
struct Journal {
    role: &'static str,
    key: String,
    length: i64,
    digest: String,
}

/// A record as it is stored: its sequence, text and digest.
pub(crate) type Stored = (String, String, String);

/// The records of a journal and its last digest (`decodeJournal`). None unless they are
/// in order, chained, and as many and as far as the head says.
pub(crate) fn decode(
    head: Option<(String, String)>,
    stored: &[Stored],
) -> Option<(Vec<Record>, String)> {
    let mut last = "0".repeat(64);
    let mut records = Vec::with_capacity(stored.len());
    for (index, (sequence, record, digest)) in stored.iter().enumerate() {
        last = chained(&last, record);
        if *sequence != (index + 1).to_string() || *digest != last {
            return None;
        }
        records.push(serde_json::from_str(record).ok()?);
    }
    let whole = match head {
        Some((length, digest)) => {
            !stored.is_empty() && length == stored.len().to_string() && digest == last
        }
        None => stored.is_empty(),
    };
    whole.then_some((records, last))
}

/// The digest of a record that comes after the one whose digest is `last`.
pub(crate) fn chained(last: &str, record: &str) -> String {
    let mut context = digest::Context::new(&digest::SHA256);
    context.update(last.as_bytes());
    context.update(record.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in context.finish().as_ref() {
        // Writing to a String does not fail.
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

impl Journal {
    async fn read(
        handler: &Handler<'_>,
        role: &'static str,
        key: &str,
    ) -> Result<(Self, Vec<Record>), Error> {
        let heads = handler.rows(HEAD, &[&role, &key]).await?;
        let head = heads.first().map(|row| {
            let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
            Ok::<_, Error>((text(0)?, text(1)?))
        });
        let rows = handler.rows(RECORDS, &[&role, &key]).await?;
        let stored = rows
            .iter()
            .map(|row| {
                let text = |at: usize| row.try_get(at).map_err(|_| Error::State);
                Ok((text(0)?, text(1)?, text(2)?))
            })
            .collect::<Result<Vec<Stored>, Error>>()?;
        let (records, digest) = decode(head.transpose()?, &stored).ok_or(Error::Handler)?;
        let journal = Self {
            role,
            key: key.to_owned(),
            length: i64::try_from(records.len()).map_err(|_| Error::State)?,
            digest,
        };
        Ok((journal, records))
    }

    async fn add(&mut self, handler: &Handler<'_>, record: &Record) -> Result<(), Error> {
        let text = serde_json::to_string(record).map_err(|_| Error::State)?;
        self.length += 1;
        self.digest = chained(&self.digest, &text);
        let Self {
            role,
            key,
            length,
            digest,
        } = &*self;
        handler
            .run(RECORD, &[role, key, length, &text, digest])
            .await?;
        handler.run(MOVE_HEAD, &[role, key, length, digest]).await?;
        Ok(())
    }
}
