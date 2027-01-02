//! The Catalog's database, as the rules of a promotion ask it, on one connection.

use catalog_source_observation_list::{Parameter, Select};
use chase_sets_api_mounts::Failed;
use chase_sets_catalog_api::requests::{Stop, not_stored};
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::targets::{self, Asks, HOLD},
    promotion::{Entry, Refusal, apply, discovery::Reads, keys::Key, session::Write},
};
use chase_sets_event_store::{
    Append, Context, DbError, Expected, NewEvent, Param, Pool, Session, StoreError, Stored,
    append_all,
};
use chase_sets_projection_runner::postgres::Error;
use serde_json::Value;
use std::borrow::Cow;
use tokio_postgres::{
    Row,
    types::{ToSql, Type},
};

/// What is said of a row that only damage explains.
pub const ODD_ROW: &str = "a row holds something else than it should";
const OPERATION: &str = "SELECT gen_random_uuid()::text";

/// Why a rule comes to no decision, besides those it has words for. No caller is told.
#[derive(Debug)]
pub enum Fault {
    /// What is stored allows no decision.
    Refused(Refusal),
    /// Someone else changed a row that this transaction reads: `isConcurrentChange`.
    Moved,
    Failed(Failed),
}

impl From<Refusal> for Fault {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error {
            Error::Database => Self::Failed(Failed("the database gave no answer".into())),
            _ => Self::Refused(Refusal::plain(ODD_ROW)),
        }
    }
}

impl From<DbError> for Fault {
    fn from(error: DbError) -> Self {
        match &error {
            DbError::Refused(state) if state == "40001" || state == "40P01" => Self::Moved,
            _ => Self::Failed(error.into()),
        }
    }
}

impl apply::Fault for Fault {
    fn moved() -> Self {
        Self::Moved
    }

    fn refused(self) -> Result<Refusal, Self> {
        match self {
            Self::Refused(refusal) => Ok(refusal),
            fault => Err(fault),
        }
    }
}

impl From<Fault> for Stop {
    fn from(fault: Fault) -> Self {
        Self::Failed(match fault {
            Fault::Refused(refusal) => Failed(refusal.words),
            Fault::Moved => Failed("what was read has changed".into()),
            Fault::Failed(failed) => failed,
        })
    }
}

pub struct Catalog(pub Session);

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

fn bound<'a>(parameter: &'a Parameter<'_>) -> Param<'a> {
    match parameter {
        Parameter::Text(text) => (text, Type::TEXT),
        Parameter::TextArray(texts) => (texts, Type::TEXT_ARRAY),
        Parameter::Integer(number) => (number, Type::INT8),
    }
}

impl Catalog {
    /// For whoever searches no keys.
    pub async fn plain(db: &Pool) -> Result<Self, Stop> {
        Ok(Self(db.session().await?))
    }

    /// A statement of what a filter finds.
    pub async fn select(&mut self, asked: &Select<'_>) -> Result<Vec<Row>, Fault> {
        let binds: Vec<Param<'_>> = asked.parameters.iter().map(bound).collect();
        Ok(self.0.query(&asked.sql, &binds).await?)
    }

    /// None of it is read unless the searches for keys have the indexes and functions they rest on.
    pub async fn open(db: &Pool) -> Result<Self, Fault> {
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
