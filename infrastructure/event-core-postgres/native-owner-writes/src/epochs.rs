//! Closing the grants that were given for a key before what they rest on changes:
//! `createPostgresConfigurationEpochStore`, as far as a change needs it. The source commits that the key
//! is closing, every store that was given grants records that it takes none of that epoch or an earlier
//! one, the source keeps a receipt of each, and only then does the change commit, with the next epoch.

use crate::{
    Failure,
    failure::STALE,
    journal::{Consumer, Epoch, Journal, Record, Role, closed_through, named},
    transaction::{self, bound, execute, rows},
};
use chase_sets_event_store::{Pool, Session, Type, column};
use std::future::Future;

/// Held by whoever adds to a journal of the key.
pub(crate) const EXCLUSIVE: &str =
    "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
/// `CONFIGURATION_EPOCH_LOCK_SQL`
pub(crate) const SHARED: &str =
    "SELECT pg_advisory_xact_lock_shared(hashtextextended('configuration_epoch:' || $1::text, 0))";
pub(crate) const IDENTIFY: &str = "INSERT INTO event_configuration_store_identity \
    (singleton, store_id, incarnation) VALUES (true, $1, gen_random_uuid()::text) ON CONFLICT DO NOTHING";
pub(crate) const IDENTITY: &str =
    "SELECT store_id, incarnation FROM event_configuration_store_identity WHERE singleton = true";

const ANOTHER_STORE: Failure = Failure::epoch("unknown or old consumer store incarnation");

/// The first record of a key that is older than its journal, which goes without it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Created {
    pub source_incarnation: String,
    pub key_creation_epoch: u64,
}

/// `readCanonicalCreation`
pub trait Creation: Sync {
    /// What the state of the key says of its creation. None is a key that does not exist, and an error
    /// one whose state and journal do not agree.
    fn read(
        &self,
        session: &mut Session,
        key: &str,
    ) -> impl Future<Output = Result<Option<Created>, Failure>> + Send;
}

/// For keys whose journal begins with their creation.
#[derive(Clone, Copy, Debug)]
pub struct FromJournal;

impl Creation for FromJournal {
    async fn read(&self, _: &mut Session, _: &str) -> Result<Option<Created>, Failure> {
        Ok(None)
    }
}

/// The way to a store. Which stores a closing needs is in the journal alone.
#[derive(Clone)]
pub struct Route {
    pub consumer: Consumer,
    pub pool: Pool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Open,
    Pending,
    Blocked,
}

/// `ConfigurationClosureStatus`
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Closure {
    pub key: String,
    pub epoch: u64,
    pub topology_revision: u64,
    pub status: Status,
    pub pending: Vec<Consumer>,
    pub reason: Option<String>,
    /// Whether another try fails the same way, until somebody repairs the route, the identity or the
    /// history of a store.
    pub is_permanent: bool,
}

impl Closure {
    fn of(key: &str, state: &Epoch) -> Self {
        let pending = state.pending().filter(|_| state.is_closing);
        Self {
            key: key.to_owned(),
            epoch: state.at,
            topology_revision: state.topology,
            status: match (state.is_closing, &state.blocked) {
                (false, _) => Status::Open,
                (true, None) => Status::Pending,
                (true, Some(_)) => Status::Blocked,
            },
            pending: pending.cloned().collect(),
            reason: state.blocked.clone(),
            is_permanent: false,
        }
    }
}

/// The keys of one source, whose journals are in the database of `pool`.
pub struct Epochs<C> {
    pool: Pool,
    incarnation: String,
    routes: Vec<Route>,
    creation: C,
}

/// The journal of a key at its source, read under the lock of the key.
struct Source {
    journal: Journal,
    state: Epoch,
}

impl Source {
    async fn add(&mut self, session: &mut Session, record: &Record) -> Result<(), Failure> {
        self.state.apply(record).map_err(Failure::epoch)?;
        self.journal.add(session, record).await
    }
}

impl<C: Creation> Epochs<C> {
    pub fn new(
        pool: Pool,
        incarnation: impl Into<String>,
        routes: Vec<Route>,
        creation: C,
    ) -> Result<Self, Failure> {
        let incarnation = incarnation.into();
        named(&incarnation).map_err(Failure::epoch)?;
        for (at, route) in routes.iter().enumerate() {
            let store = &route.consumer.store_id;
            let mut others = routes[..at].iter();
            if others.any(|other| other.consumer.store_id == *store) {
                return Err(Failure::epoch("duplicate consumer routes"));
            }
        }
        Ok(Self {
            pool,
            incarnation,
            routes,
            creation,
        })
    }

    /// Says that the key is closing, in the transaction of the change. A key that is closing already
    /// stays as it is. Call it before the change is written.
    pub async fn begin_closure(
        &self,
        session: &mut Session,
        key: &str,
    ) -> Result<Closure, Failure> {
        named(key).map_err(Failure::epoch)?;
        bound(session).await?;
        let mut source = self.locked(session, key).await?;
        if !source.state.is_closing {
            let closing = source.state.closing();
            source.add(session, &closing).await?;
        }
        Ok(Closure::of(key, &source.state))
    }

    /// Opens the next epoch, in the transaction that writes the change. Refused while a store has not
    /// answered.
    pub async fn install_closure(
        &self,
        session: &mut Session,
        key: &str,
    ) -> Result<Closure, Failure> {
        bound(session).await?;
        let mut source = self.locked(session, key).await?;
        let applied = source.state.applied();
        source.add(session, &applied).await?;
        Ok(Closure::of(key, &source.state))
    }

    /// Has every store that has not answered yet close the key, in transactions of their own, and
    /// keeps the receipts. A store that is asked twice answers the same, so this can be called again
    /// after an answer was lost. Time alone never closes a key.
    ///
    /// A store that cannot be asked is no error: the closure says why, and [`Failure::NotClosing`] is a
    /// closure somebody else has finished.
    pub async fn drive_closure(&self, key: &str) -> Result<Closure, Failure> {
        let closing = self.shared(key).await?;
        if !closing.is_closing {
            return Err(Failure::NotClosing);
        }
        for consumer in closing.pending() {
            let Err(failure) = self.close_at(key, &closing, consumer).await else {
                continue;
            };
            // Once somebody else has finished this closing, what it met says nothing.
            let is_current = self.block(key, &closing, consumer).await?;
            let state = self.shared(key).await?;
            return Ok(Closure {
                reason: Some(failure.to_string()),
                is_permanent: is_current && failure.is_fault(),
                ..Closure::of(key, &state)
            });
        }
        Ok(Closure::of(key, &self.shared(key).await?))
    }

    /// Has one store close the key, and keeps its receipt.
    async fn close_at(
        &self,
        key: &str,
        closing: &Epoch,
        consumer: &Consumer,
    ) -> Result<(), Failure> {
        let mut routes = self.routes.iter();
        let Some(route) = routes.find(|route| route.consumer == *consumer) else {
            let why = format!("unavailable store {}", consumer.store_id);
            return Err(Failure::Epoch(why.into()));
        };
        transaction::run(&route.pool, async |session| {
            lock(session, key).await?;
            if stored(session).await?.as_ref() != Some(consumer) {
                return Err(ANOTHER_STORE);
            }
            let (mut journal, records) = Journal::read(session, Role::Consumer, key).await?;
            let last = closed_through(&records).map_err(Failure::epoch)?;
            let guard = closing.guard();
            if last == Some(&guard) {
                return Ok(());
            }
            guard.follows(last).map_err(Failure::epoch)?;
            let through = Record::ClosedThrough { guard };
            journal.add(session, &through).await
        })
        .await?;
        transaction::run(&self.pool, async |session| {
            let mut source = self.locked(session, key).await?;
            if (source.state.at, source.state.topology) != (closing.at, closing.topology) {
                return Err(Failure::epoch(STALE));
            }
            if source.state.pending().any(|pending| pending == consumer) {
                let receipt = closing.receipt(consumer);
                source.add(session, &receipt).await?;
            }
            Ok(())
        })
        .await
    }

    /// Records that a store could not be asked. False when the closing is another one by now.
    async fn block(
        &self,
        key: &str,
        closing: &Epoch,
        consumer: &Consumer,
    ) -> Result<bool, Failure> {
        transaction::run(&self.pool, async |session| {
            let mut source = self.locked(session, key).await?;
            if !source.state.is_closing || source.state.at != closing.at {
                return Ok(false);
            }
            let reason = format!("consumer {} closure unavailable", consumer.store_id);
            // The journal is read whole each time, so the same failure adds nothing to it.
            if source.state.blocked.as_ref() != Some(&reason) {
                let blocked = Record::Blocked { reason };
                source.add(session, &blocked).await?;
            }
            Ok(true)
        })
        .await
    }

    async fn shared(&self, key: &str) -> Result<Epoch, Failure> {
        transaction::run(&self.pool, async |session| {
            rows(session, SHARED, &[(&key as _, Type::TEXT)]).await?;
            Ok(self.load(session, key).await?.state)
        })
        .await
    }

    async fn locked(&self, session: &mut Session, key: &str) -> Result<Source, Failure> {
        lock(session, key).await?;
        self.load(session, key).await
    }

    async fn load(&self, session: &mut Session, key: &str) -> Result<Source, Failure> {
        let (journal, records) = Journal::read(session, Role::Source, key).await?;
        let created = match records.first() {
            Some(Record::Created { .. }) => None,
            _ => self.creation.read(session, key).await?,
        };
        let created = created.map(|created| Record::Created {
            source_incarnation: created.source_incarnation,
            key_creation_epoch: created.key_creation_epoch,
        });
        let state = Epoch::replay(created.into_iter().chain(records)).map_err(Failure::epoch)?;
        if state.source != self.incarnation {
            return Err(Failure::epoch("old source incarnation"));
        }
        Ok(Source { journal, state })
    }
}

/// Takes the lock of a key, for whoever writes something else under it before it is closed.
pub async fn lock(session: &mut Session, key: &str) -> Result<(), Failure> {
    let of = [(&key as _, Type::TEXT)];
    rows(session, EXCLUSIVE, &of).await.map(drop)
}

/// Who the store of this database is, in a transaction of its caller's. A new database is given an
/// incarnation the first time.
pub async fn identify(session: &mut Session, store_id: &str) -> Result<Consumer, Failure> {
    let store = resident(session, store_id).await?;
    let is_it = store.store_id == store_id;
    is_it.then_some(store).ok_or(ANOTHER_STORE)
}

/// The same for an owner that may live in the database of another, whose name the store has then.
/// `store_id` is only what a new database is called.
pub async fn resident(session: &mut Session, store_id: &str) -> Result<Consumer, Failure> {
    execute(session, IDENTIFY, &[(&store_id as _, Type::TEXT)]).await?;
    stored(session).await?.ok_or(ANOTHER_STORE)
}

/// The same in a transaction of its own.
pub async fn identity(pool: &Pool, store_id: &str) -> Result<Consumer, Failure> {
    transaction::run(pool, async |session| identify(session, store_id).await).await
}

async fn stored(session: &mut Session) -> Result<Option<Consumer>, Failure> {
    let rows = rows(session, IDENTITY, &[]).await?;
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Consumer {
        store_id: column(row, 0)?,
        incarnation: column(row, 1)?,
    }))
}
