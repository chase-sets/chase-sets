//! What an event of a connection owes to those who were given a grant that rests on the connection:
//! `createConnectionEpochs` and `createConnectionPersistence` of `owner-epochs.ts`.
//!
//! Marketplace puts a listing on sale by such a grant. Before the event is stored, every store that holds one says
//! that it takes none any more, and the next epoch begins in the transaction of the event. While one has not said
//! so, only that the connection is closing is kept.

use crate::NAME;
use chase_sets_channels_connection_runner::CONNECTED;
use chase_sets_event_store::{
    Append, Expected, Param, Pool, Session, StoreError, Stored, Type, append, column,
};
use chase_sets_owner_writes::{
    Created, Creation, Epochs, Failure, Route, identify, identity, lock, transaction,
};

/// The only other store that is given grants of this one.
pub const MARKETPLACE: &str = "marketplace";
pub const FIRST: &str = "SELECT event_type, stream_version FROM event_store_events \
    WHERE stream_id = $1 ORDER BY stream_version LIMIT 1";
const HEAD: &str = "SELECT current_version FROM event_store_streams WHERE stream_id = $1";
const UNMADE: Failure = Failure::Epoch(std::borrow::Cow::Borrowed(
    "Channels canonical Connection creation unavailable",
));

/// Why an event of a connection was not stored.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Stop {
    /// Somebody else stored one first, so the connection is to be looked at once more.
    Conflict,
    /// `connection-change-pending`: a store has not said yet that it takes no more grants.
    Pending,
    /// Everything else. Whether the event is stored may be unknown.
    Failed,
}

impl From<Failure> for Stop {
    fn from(_: Failure) -> Self {
        Self::Failed
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Conflict,
            _ => Self::Failed,
        }
    }
}

/// `readCanonicalCreation`: a connection is as old as its first event, and so is its first epoch.
struct FromStream(String);

impl Creation for FromStream {
    async fn read(&self, session: &mut Session, key: &str) -> Result<Option<Created>, Failure> {
        let id = key.strip_prefix("connection/").ok_or(UNMADE)?;
        let stream = stream(id);
        let rows = session.query(FIRST, &[(&stream, Type::TEXT)]).await?;
        let row = rows.first().ok_or(UNMADE)?;
        let (first, version): (String, i64) = (column(row, 0)?, column(row, 1)?);
        if (first.as_str(), version) != (CONNECTED, 1) {
            return Err(UNMADE);
        }
        Ok(Some(Created {
            source_incarnation: self.0.clone(),
            key_creation_epoch: 0,
        }))
    }
}

/// Whether an event that expects this version comes right after what the stream has.
fn is_next(expected: Expected, head: Option<i64>) -> bool {
    match expected {
        Expected::Any => true,
        Expected::Version(version) => version == head.unwrap_or(0),
    }
}

pub fn stream(id: &str) -> String {
    format!("{NAME}.connection-{id}")
}

/// `connectionOwnerKey`: what a grant names when it rests on a connection.
fn key(id: &str) -> String {
    format!("connection/{id}")
}

/// Where the events of connections are, and who else has to know of them.
#[derive(Clone, Copy)]
pub struct Fence<'a> {
    pub db: &'a Pool,
    pub marketplace: &'a Pool,
}

impl Fence<'_> {
    /// Stores events of one connection, after the grants that rest on it have ended.
    pub async fn append(&self, id: &str, events: Append<'_>) -> Result<Vec<Stored>, Stop> {
        let mut session = self.open(id, events.expected).await?;
        let stored = append(&mut session, events).await.map_err(Stop::from);
        transaction::finish(session, stored).await
    }

    /// The transaction of a change of one connection, in which the grants that rest on it have ended. Whoever
    /// changes one opens it like this, so until its end the connection stays at the version it is expected at.
    pub async fn open(&self, id: &str, expected: Expected) -> Result<Session, Stop> {
        if let Some(session) = self.try_once(id, expected).await? {
            return Ok(session);
        }
        self.drive(&key(id)).await?;
        self.try_once(id, expected).await?.ok_or(Stop::Pending)
    }

    /// None when others have to be asked first: then it leaves only that.
    async fn try_once(&self, id: &str, expected: Expected) -> Result<Option<Session>, Stop> {
        let mut session = transaction::begin(self.db).await?;
        match self.close(&mut session, id, expected).await {
            Ok(true) => Ok(Some(session)),
            closing => {
                transaction::finish(session, closing).await?;
                Ok(None)
            }
        }
    }

    /// Whether the grants have ended, and the next epoch begins with this transaction.
    async fn close(
        &self,
        session: &mut Session,
        id: &str,
        expected: Expected,
    ) -> Result<bool, Stop> {
        let own = identify(session, NAME).await?;
        let key = key(id);
        lock(session, &key).await?;
        let stream = stream(id);
        let of: [Param<'_>; 1] = [(&stream, Type::TEXT)];
        let head = session.query(HEAD, &of).await.map_err(StoreError::from)?;
        let head: Option<i64> = match head.first() {
            Some(row) => Some(column(row, 0).map_err(StoreError::from)?),
            None => None,
        };
        // A change that comes too late ends no grant of the epoch that others have begun.
        if !is_next(expected, head) {
            return Err(Stop::Conflict);
        }
        // Nobody holds a grant that rests on a connection there was none of.
        if head.is_some() {
            let epochs = self.epochs(own.incarnation, Vec::new())?;
            let closing = epochs.begin_closure(session, &key).await?;
            if !closing.pending.is_empty() {
                return Ok(false);
            }
            epochs.install_closure(session, &key).await?;
        }
        Ok(true)
    }

    /// Asks those who have not said so. Its caller holds no transaction.
    async fn drive(&self, key: &str) -> Result<(), Stop> {
        let own = identity(self.db, NAME).await?;
        // Without a way to it the closing says that it could not be asked.
        let consumer = identity(self.marketplace, MARKETPLACE).await.ok();
        let route = consumer.map(|consumer| Route {
            consumer,
            pool: self.marketplace.clone(),
        });
        let epochs = self.epochs(own.incarnation, route.into_iter().collect())?;
        match epochs.drive_closure(key).await {
            Ok(closure) if closure.pending.is_empty() => Ok(()),
            // Somebody else has finished it, and may have changed the connection.
            Err(Failure::NotClosing) => Ok(()),
            Ok(_) => Err(Stop::Pending),
            Err(failure) => Err(failure.into()),
        }
    }

    fn epochs(
        &self,
        incarnation: String,
        routes: Vec<Route>,
    ) -> Result<Epochs<FromStream>, Failure> {
        let creation = FromStream(incarnation.clone());
        Epochs::new(self.db.clone(), incarnation, routes, creation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_change_that_comes_too_late_is_not_the_next() {
        assert!(is_next(Expected::Version(0), None));
        assert!(is_next(Expected::Version(3), Some(3)));
        assert!(is_next(Expected::Any, Some(3)));
        for (seen, head) in [(3, Some(4)), (0, Some(1)), (4, Some(3)), (1, None)] {
            assert!(!is_next(Expected::Version(seen), head), "{seen}");
        }
    }
}
