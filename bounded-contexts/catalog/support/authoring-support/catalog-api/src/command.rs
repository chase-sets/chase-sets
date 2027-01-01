//! One command on one record's stream: it reads the whole stream, decides on what the record is
//! now, and appends at the version it decided on.

use crate::{NAME, Refused, Stop};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, Session, StoreError, Stored, append, read_stream,
};
use chase_sets_owner_writes::{Failure, Finished, OwnerWrite, Step};
use http::StatusCode;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

/// `CatalogLifecycleStatus`. An Option is only ever active or deprecated.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Draft,
    Active,
    Deprecated,
    Archived,
}

/// The kind of an event, and its payload.
pub type Event = (&'static str, Value);

/// What the events of one stream add up to. It is written into an answer as it is.
pub trait Record: Serialize + Sized {
    /// The record after one more event. None for an event that says something else than its kind
    /// does, or that nothing can follow.
    fn after(now: Option<Self>, kind: &str, payload: &Value) -> Option<Self>;
}

/// An event's payload, or a part of the record made of it.
pub fn read<T: DeserializeOwned>(payload: &Value) -> Option<T> {
    T::deserialize(payload).ok()
}

/// Carries out the commands of one request.
pub struct Commands<'a> {
    pub db: &'a Pool,
    /// Where the requests are that rest on what an item is in: `pricingPredicateConsumerPool`.
    pub requests: &'a Pool,
    pub context: Context,
    pub commits: &'a Commits,
}

/// A record as a command found it. None for one that nobody created.
pub struct Seen<R> {
    pub now: Option<R>,
    pub version: i64,
}

impl<R: Record> Seen<R> {
    pub async fn on(db: &mut Session, stream: &str) -> Result<Self, StoreError> {
        let history = read_stream(db, stream, usize::MAX).await?;
        Ok(Self {
            now: told(None, &history)?,
            version: history.last().map_or(0, |event| event.version),
        })
    }

    /// The record as it is now, for a command that has nothing to change.
    pub fn answer(self, id: &str) -> Result<Value, Stop> {
        let record = self.now.ok_or(StoreError::History)?;
        let snapshot = serde_json::to_value(record).map_err(|_| unwritten())?;
        Ok(json!({
            "id": id,
            "version": self.version,
            "status": snapshot["status"],
            "snapshot": snapshot,
        }))
    }
}

impl Commands<'_> {
    pub async fn carry_out<R: Record>(
        &self,
        stream: &str,
        id: &str,
        decide: impl FnOnce(Option<&R>) -> Result<Event, Refused>,
    ) -> Result<Value, Stop> {
        let seen = self.look(stream).await?;
        let event = decide(seen.now.as_ref())?;
        self.change(stream, id, seen, [event]).await
    }

    pub async fn look<R: Record>(&self, stream: &str) -> Result<Seen<R>, Stop> {
        Ok(Seen::on(&mut self.db.session().await?, stream).await?)
    }

    /// Writes what was decided on the record as it was seen, unless someone else changed it since.
    /// Answers with the record as the command left it: `commandSnapshotResponse`.
    pub async fn change<R: Record>(
        &self,
        stream: &str,
        id: &str,
        seen: Seen<R>,
        events: impl IntoIterator<Item = Event>,
    ) -> Result<Value, Stop> {
        let stored = self.append(stream, seen.version, events).await?;
        self.changed(id, seen, &stored)
    }

    /// [`Self::change`] for an event that others may have decided on. What `key` names is closed to them
    /// in the same transaction, once the requests that rest on it have come to an end. One that nobody
    /// can say the end of is a conflict, and nothing is stored.
    pub async fn change_closing<R: Record>(
        &self,
        stream: &str,
        id: &str,
        seen: Seen<R>,
        event: Event,
        key: String,
    ) -> Result<Value, Stop> {
        let keys = [key];
        let mut writes = OwnerWrite::new(self.db, Some(self.requests));
        loop {
            let mut write = writes.begin().await?;
            let done = match write.enroll(&keys).await {
                Ok(()) => {
                    let events = [event.clone()];
                    self.append_on(&mut write.session, stream, seen.version, events)
                        .await
                }
                Err(failure) => Err(failure.into()),
            };
            if let Finished::Done(stored) = writes.finish(write, done).await? {
                return self.changed(id, seen, &stored);
            }
        }
    }

    /// The record after what was stored of it, which the answer's headers name.
    pub fn changed<R: Record>(
        &self,
        id: &str,
        seen: Seen<R>,
        stored: &[Stored],
    ) -> Result<Value, Stop> {
        self.commits.record(NAME, stored);
        let seen = Seen {
            now: told(seen.now, stored)?,
            version: stored.last().map_or(seen.version, |event| event.version),
        };
        seen.answer(id)
    }

    /// Writes events after the version a stream was seen at. The answer's headers name them only if
    /// the caller records them, as the TypeScript command handler does.
    pub async fn append(
        &self,
        stream: &str,
        version: i64,
        events: impl IntoIterator<Item = Event>,
    ) -> Result<Vec<Stored>, Stop> {
        let mut db = self.db.session().await?;
        self.append_on(&mut db, stream, version, events).await
    }

    /// The same on a session of the caller's, whose open transaction it becomes part of.
    pub async fn append_on(
        &self,
        db: &mut Session,
        stream: &str,
        version: i64,
        events: impl IntoIterator<Item = Event>,
    ) -> Result<Vec<Stored>, Stop> {
        let events = events.into_iter().map(|(kind, payload)| NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        });
        let events: Vec<_> = events.collect();
        let write = Append {
            stream,
            expected: Expected::Version(version),
            context: &self.context,
            events: &events,
        };
        append(db, write).await.map_err(not_stored)
    }
}

/// Why nothing was appended, or why nobody knows whether it was.
pub fn not_stored(error: StoreError) -> Stop {
    match error {
        StoreError::Conflict => Stop::Told(conflict(
            "Expected stream version does not match current version.",
        )),
        error => error.into(),
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Db(error) => error.into(),
            Failure::TimedOut(Step::Commit) => {
                Self::Told(conflict(&failure.to_string()).unconfirmed())
            }
            failure => Self::Told(conflict(&failure.to_string())),
        }
    }
}

/// What a record is after more events.
pub fn told<R: Record>(now: Option<R>, events: &[Stored]) -> Result<Option<R>, StoreError> {
    events.iter().try_fold(now, |now, event| {
        R::after(now, &event.kind, &event.payload)
            .map(Some)
            .ok_or(StoreError::History)
    })
}

/// Someone else changed the record first.
pub fn conflict(told: &str) -> Answer {
    Answer::error(StatusCode::CONFLICT, "conflict", told)
}

fn unwritten() -> Failed {
    Failed("a record could not be written as JSON".into())
}
