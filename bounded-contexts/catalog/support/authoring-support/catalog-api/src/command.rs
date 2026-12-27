//! One command on one record's stream: it reads the whole stream, decides on what the record is
//! now, and appends at the version it decided on.

use crate::{NAME, Refused, Stop};
use chase_sets_api_mounts::{Answer, Commits, Failed};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, Stored, append, read_stream,
};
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
    pub context: Context,
    pub commits: &'a Commits,
}

impl Commands<'_> {
    /// Answers with the record as the command left it: `commandSnapshotResponse`.
    pub async fn carry_out<R: Record>(
        &self,
        stream: &str,
        id: &str,
        decide: impl FnOnce(Option<&R>) -> Result<Event, Refused>,
    ) -> Result<Value, Stop> {
        let mut db = self.db.session().await?;
        let history = read_stream(&mut db, stream, usize::MAX).await?;
        let now: Option<R> = told(None, &history)?;
        let (kind, payload) = decide(now.as_ref())?;
        let version = history.last().map_or(0, |event| event.version);
        let stored = append(
            &mut db,
            Append {
                stream,
                expected: Expected::Version(version),
                context: &self.context,
                events: &[NewEvent {
                    kind,
                    payload,
                    metadata: Value::Null,
                }],
            },
        )
        .await
        .map_err(|error| match error {
            StoreError::Conflict => Stop::Told(overtaken()),
            error => error.into(),
        })?;
        self.commits.record(NAME, &stored);
        let record = told(now, &stored)?.ok_or(StoreError::History)?;
        let snapshot = serde_json::to_value(record).map_err(|_| unwritten())?;
        Ok(json!({
            "id": id,
            "version": version + 1,
            "status": snapshot["status"],
            "snapshot": snapshot,
        }))
    }
}

fn told<R: Record>(now: Option<R>, events: &[Stored]) -> Result<Option<R>, StoreError> {
    events.iter().try_fold(now, |now, event| {
        R::after(now, &event.kind, &event.payload)
            .map(Some)
            .ok_or(StoreError::History)
    })
}

/// Someone else changed the record first.
fn overtaken() -> Answer {
    Answer::error(
        StatusCode::CONFLICT,
        "conflict",
        "Expected stream version does not match current version.",
    )
}

fn unwritten() -> Failed {
    Failed("a record could not be written as JSON".into())
}
