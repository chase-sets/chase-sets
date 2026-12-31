//! The Catalog's database, as the rules of a promotion ask it, on one connection.

use chase_sets_api_mounts::Failed;
use chase_sets_catalog_api::requests::{Stop, not_stored};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::targets::{self, Asks, HOLD},
    promotion::{Entry, Refusal, discovery::Reads, keys::Key, session::Write},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Pool, Session, StoreError, Stored, append_all,
};
use chase_sets_projection_runner::postgres::Error;
use serde_json::Value;
use std::borrow::Cow;
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

const OPERATION: &str = "SELECT gen_random_uuid()::text";

/// Why a rule comes to no decision, besides those it has words for. No caller is told.
#[derive(Debug)]
pub struct Fault(pub Failed);

impl From<Refusal> for Fault {
    fn from(refusal: Refusal) -> Self {
        Self(Failed(refusal.words))
    }
}

impl From<Error> for Fault {
    fn from(_: Error) -> Self {
        Self(Failed("a row holds something else than it should".into()))
    }
}

impl From<DbError> for Fault {
    fn from(error: DbError) -> Self {
        Self(error.into())
    }
}

impl From<Fault> for Stop {
    fn from(fault: Fault) -> Self {
        Self::Failed(fault.0)
    }
}

pub struct Catalog(Session);

impl Asks for Catalog {
    type Error = Fault;

    async fn ask(
        &mut self,
        sql: &'static str,
        binds: &[(&(dyn ToSql + Sync), Type)],
    ) -> Result<Vec<Row>, Fault> {
        Ok(self.0.query(sql, binds).await?)
    }
}

impl Reads for Catalog {
    type Error = Fault;

    async fn stream(&mut self, stream: &str) -> Result<Vec<Entry>, Fault> {
        targets::stream(self, stream).await
    }

    async fn locate(&mut self, key: &Key) -> Result<Vec<String>, Fault> {
        targets::locate(self, key).await
    }
}

impl Catalog {
    /// None of it is read unless the searches for keys have the indexes and functions they rest on.
    pub async fn open(db: &Pool) -> Result<Self, Stop> {
        let mut catalog = Self(db.session().await?);
        targets::ready(&mut catalog).await?;
        Ok(catalog)
    }

    /// The name of one operation, which every event of it about a key says.
    pub async fn operation(&mut self) -> Result<String, Fault> {
        let rows = self.ask(OPERATION, &[]).await?;
        let id = rows.first().and_then(|row| row.try_get(0).ok());
        id.ok_or_else(|| Error::Database.into())
    }

    /// Stores all of it, or nothing where one of the streams has changed since it was read.
    pub async fn write(
        &mut self,
        context: &Context,
        writes: &[Write],
    ) -> Result<Vec<Stored>, Stop> {
        let mut decided = Vec::new();
        for write in writes {
            let expected = i64::try_from(write.expected).map_err(|_| Fault::from(Error::State))?;
            let events = write.events.iter().map(|event| match event.kind {
                Cow::Borrowed(kind) => Ok(NewEvent {
                    kind,
                    payload: event.payload.clone(),
                    metadata: Value::Null,
                }),
                Cow::Owned(_) => Err(Fault::from(Error::State)),
            });
            let events: Vec<NewEvent> = events.collect::<Result<_, _>>()?;
            decided.push((&write.stream, Expected::Version(expected), events));
        }
        let appends = decided.iter().map(|(stream, expected, events)| Append {
            stream,
            expected: *expected,
            context,
            events,
        });
        let appends: Vec<_> = appends.collect();
        self.0.begin().await?;
        match self.store(&appends).await {
            Ok(stored) => {
                let ended = self.0.commit().await;
                ended.map_err(|error| not_stored(error.into()))?;
                Ok(stored.into_iter().flatten().collect())
            }
            Err(error) => {
                // A connection that cannot roll back is closed, which does.
                let _ = self.0.rollback().await;
                Err(error)
            }
        }
    }

    async fn store(&mut self, appends: &[Append<'_>]) -> Result<Vec<Vec<Stored>>, Stop> {
        self.0.batch(HOLD).await?;
        let stored: Result<_, StoreError> = append_all(&mut self.0, appends).await;
        stored.map_err(not_stored)
    }
}
