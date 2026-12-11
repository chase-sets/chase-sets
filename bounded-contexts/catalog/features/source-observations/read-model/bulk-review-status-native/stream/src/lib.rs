//! Source Observation bulk-review replay. Unlike the status URL, this
//! operation never falls back to a Merge Candidate in the shared jobs table.
//! The HTTP host checks catalog.view and owns the lease and response sink.

use catalog_observation_bulk_review_status::{
    InvalidJob, Owner, ReadStage, read::Read, status_from_row,
};
use chase_sets_durable_job_stream::{
    EventHistory, FrameSink, JobSnapshot, ReadEventPage, Replay, StoredEventStream, StoredEventStreamError,
    StoredEventStreamSession, StoredJobEvent, StreamTiming, resume_after,
};
use serde_json::Value;
use std::time::Duration;

const EVENTS_TABLE: &str = "catalog_source_observation_bulk_review_job_events";

/// The host supplies an existing Catalog read capability and cancellable job
/// wait. History returns the persisted public snapshot, not a job-row payload.
pub trait ObservationReplayIo: ReadEventPage<Snapshot = Value> {
    fn select_current(
        &mut self,
        read: &Read,
    ) -> impl Future<Output = Result<Option<Value>, Self::Error>> + Send;
    fn cancelled(&self) -> bool;
    fn wait_for_job(
        &mut self,
        job_id: &str,
        poll: Duration,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReplayError<E> {
    Io(E),
    InvalidJob(InvalidJob),
    InvalidEvent,
}

pub struct ObservationReplay<'a> {
    job_id: &'a str,
    owner: Owner<'a>,
}

impl<'a> ObservationReplay<'a> {
    /// Call only after HTTP permission is established. Never read history on a
    /// miss, mismatched owner or wrong job family.
    pub async fn admit<R: ObservationReplayIo>(
        owner: Owner<'a>,
        job_id: &'a str,
        io: &mut R,
    ) -> Result<Option<Self>, ReplayError<R::Error>> {
        let admitted = Self { job_id, owner };
        Ok(admitted.current(io).await?.map(|_| admitted))
    }

    pub fn connection_key(&self) -> String {
        format!("account:{}:user:{}", self.owner.account, self.owner.user)
    }

    pub async fn pump<R: ObservationReplayIo>(
        &self,
        io: &mut R,
        last_event_id: Option<&str>,
        first_query_cursor: Option<&str>,
        now_ms: impl FnMut() -> u64 + Send,
        write: impl FrameSink<R::Error>,
    ) -> Result<(), StoredEventStreamError<ReplayError<R::Error>>> {
        let history = EventHistory::new(EVENTS_TABLE).expect("Catalog's fixed event table");
        StoredEventStream::new(&history, self.job_id)
            .pump(
                Replay::new(resume_after(last_event_id, first_query_cursor), None, None),
                StreamTiming::new(None, None),
                &mut Session { scope: self, io },
                |snapshot| present(self.job_id, snapshot),
                now_ms,
                IoSink(write),
            )
            .await
    }

    async fn current<R: ObservationReplayIo>(
        &self,
        io: &mut R,
    ) -> Result<Option<Value>, ReplayError<R::Error>> {
        if io.cancelled() {
            return Ok(None);
        }
        let row = io
            .select_current(&Read::status(self.job_id))
            .await
            .map_err(ReplayError::Io)?;
        match row {
            Some(row) if !io.cancelled() && row["job_id"] == self.job_id => {
                status_from_row(ReadStage::Observation, self.owner, &row)
                    .map_err(ReplayError::InvalidJob)
            }
            _ => Ok(None),
        }
    }
}

struct IoSink<W>(W);

impl<E: Send, W: FrameSink<E>> FrameSink<ReplayError<E>> for IoSink<W> {
    async fn write(&mut self, frame: String) -> Result<(), ReplayError<E>> {
        self.0.write(frame).await.map_err(ReplayError::Io)
    }
}

struct Session<'scope, 'request, R> {
    scope: &'scope ObservationReplay<'request>,
    io: &'scope mut R,
}

impl<R: ObservationReplayIo> ReadEventPage for Session<'_, '_, R> {
    type Snapshot = Value;
    type Error = ReplayError<R::Error>;

    async fn select_event_page(
        &mut self,
        statement: &str,
        job_id: &str,
        after_sequence: i32,
    ) -> Result<Vec<StoredJobEvent<Value>>, Self::Error> {
        let rows = self
            .io
            .select_event_page(statement, job_id, after_sequence)
            .await
            .map_err(ReplayError::Io)?;
        if rows.iter().any(|row| row.event_name.contains(['\r', '\n'])) {
            return Err(ReplayError::InvalidEvent);
        }
        Ok(rows)
    }
}

impl<R: ObservationReplayIo> StoredEventStreamSession for Session<'_, '_, R> {
    fn cancelled(&self) -> bool {
        self.io.cancelled()
    }

    fn supports_snapshot(&self) -> bool {
        true
    }

    fn checks_terminal_snapshot(&self) -> bool {
        true
    }

    async fn load_current_snapshot(&mut self, _job_id: &str) -> Result<Option<Value>, Self::Error> {
        self.scope.current(self.io).await
    }

    async fn wait_for_events(
        &mut self,
        job_id: &str,
        _after_sequence: u64,
        poll: Duration,
    ) -> Result<(), Self::Error> {
        self.io
            .wait_for_job(job_id, poll)
            .await
            .map_err(ReplayError::Io)
    }
}

fn present<E>(job_id: &str, snapshot: Value) -> Result<JobSnapshot, ReplayError<E>> {
    let snapshot: Value = match snapshot {
        Value::String(text) => {
            serde_json::from_str(&text).map_err(|_| ReplayError::InvalidEvent)?
        }
        value => value,
    };
    if snapshot["jobId"] != job_id {
        return Err(ReplayError::InvalidEvent);
    }
    Ok(JobSnapshot {
        terminal: matches!(snapshot["status"].as_str(), Some("completed" | "failed")),
        json: serde_json::to_string(&snapshot).map_err(|_| ReplayError::InvalidEvent)?,
    })
}

#[cfg(test)]
mod tests;
