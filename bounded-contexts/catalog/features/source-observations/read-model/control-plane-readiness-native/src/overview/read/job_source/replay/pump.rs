use std::{future::Future, sync::LazyLock, time::Duration};

use chase_sets_durable_job_stream::{
    EventPageSource, FrameSink, JobEvent, JobSnapshot, ReadEventPage, Replay, StreamTiming,
    pump_events, resume_after,
};
use chase_sets_platform_runtime::durable_job_by_id_select;
use serde_json::{Value, from_str, value::RawValue};

use super::{HistoryFailure, Identity, IntegrationJobReads, IntegrationReplay, JobScope, Row};

static CURRENT_JOB: LazyLock<String> = LazyLock::new(|| {
    durable_job_by_id_select(super::super::TABLE).expect("fixed Catalog jobs table")
});

/// The host supplies its existing by-ID Catalog job read and cancellable wait.
/// The snapshot port returns a raw row, not a pre-authorized public response.
pub trait IntegrationReplayIo: ReadEventPage<Snapshot = Box<RawValue>> {
    fn cancelled(&self) -> bool;

    fn read_current_job(
        &mut self,
        statement: &str,
        job_id: &str,
    ) -> impl Future<Output = Result<Option<Row>, Self::Error>> + Send;

    fn wait_for_job(
        &mut self,
        job_id: &str,
        after_sequence: u64,
        poll: Duration,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

#[derive(Debug)]
pub enum StreamFailure<E> {
    History(HistoryFailure<E>),
    CurrentRead(E),
    CurrentRow(serde_json::Error),
    Presentation(serde_json::Error),
    Wait(E),
    Write(E),
}

impl<'request> IntegrationReplay<'request> {
    pub async fn admit_session<R: IntegrationReplayIo>(
        reads: &IntegrationJobReads,
        io: &mut R,
        job_id: &'request str,
        scope: &'request JobScope,
        utc_ms: impl FnMut() -> i128 + Send,
    ) -> Result<Option<Self>, StreamFailure<R::Error>> {
        let admitted = Self {
            job_id,
            scope,
            reads: *reads,
        };
        let mut source = Source {
            admitted: &admitted,
            io,
            utc_ms,
        };
        if source.cancelled() || source.load_snapshot().await?.is_none() {
            return Ok(None);
        }
        Ok(Some(admitted))
    }

    /// The caller already holds the host's stream permit and owns the sink.
    /// Use the admitted job for every resume, snapshot and wake.
    pub async fn pump<R: IntegrationReplayIo>(
        &self,
        io: &mut R,
        last_event_id: Option<&str>,
        first_query_cursor: Option<&str>,
        monotonic_ms: impl FnMut() -> u64 + Send,
        utc_ms: impl FnMut() -> i128 + Send,
        write: impl FrameSink<R::Error>,
    ) -> Result<(), StreamFailure<R::Error>> {
        pump_events(
            Replay::new(resume_after(last_event_id, first_query_cursor), None, None),
            StreamTiming::new(None, None),
            &mut Source {
                admitted: self,
                io,
                utc_ms,
            },
            monotonic_ms,
            Sink(write),
        )
        .await
    }
}

struct Sink<W>(W);

impl<E: Send, W: FrameSink<E>> FrameSink<StreamFailure<E>> for Sink<W> {
    async fn write(&mut self, frame: String) -> Result<(), StreamFailure<E>> {
        self.0.write(frame).await.map_err(StreamFailure::Write)
    }
}

struct Source<'run, 'request, R, C> {
    admitted: &'run IntegrationReplay<'request>,
    io: &'run mut R,
    utc_ms: C,
}

impl<R: IntegrationReplayIo, C: FnMut() -> i128 + Send> EventPageSource for Source<'_, '_, R, C> {
    type Error = StreamFailure<R::Error>;

    fn cancelled(&self) -> bool {
        self.io.cancelled()
    }

    async fn load_events(&mut self, after_sequence: u64) -> Result<Vec<JobEvent>, Self::Error> {
        self.admitted
            .read_page(self.io, after_sequence)
            .await
            .map_err(StreamFailure::History)?
            .into_iter()
            .map(|event| {
                let snapshot = present(&event.snapshot).map_err(StreamFailure::Presentation)?;
                Ok(JobEvent {
                    sequence: event.sequence as u64,
                    name: event.event_name,
                    json: snapshot.json,
                    terminal: snapshot.terminal,
                })
            })
            .collect()
    }

    fn supports_snapshot(&self) -> bool {
        true
    }

    fn checks_terminal_snapshot(&self) -> bool {
        true
    }

    async fn load_snapshot(&mut self) -> Result<Option<JobSnapshot>, Self::Error> {
        let row = self
            .io
            .read_current_job(&CURRENT_JOB, self.admitted.job_id)
            .await
            .map_err(StreamFailure::CurrentRead)?;
        if self.io.cancelled() {
            return Ok(None);
        }
        self.admitted
            .reads
            .detail_from_row(
                row,
                self.admitted.job_id,
                self.admitted.scope,
                &mut self.utc_ms,
            )
            .map_err(StreamFailure::CurrentRow)?
            .as_deref()
            .map(present)
            .transpose()
            .map_err(StreamFailure::Presentation)
    }

    async fn wait(&mut self, after_sequence: u64, poll: Duration) -> Result<(), Self::Error> {
        self.io
            .wait_for_job(self.admitted.job_id, after_sequence, poll)
            .await
            .map_err(StreamFailure::Wait)
    }
}

fn present(raw: &RawValue) -> serde_json::Result<JobSnapshot> {
    let identity: Identity = from_str(raw.get())?;
    // JSONB can carry layout whitespace. Only compact JSON is a valid SSE data line.
    let value: Value = from_str(raw.get())?;
    Ok(JobSnapshot {
        json: serde_json::to_string(&value)?,
        terminal: matches!(identity.status.as_str(), "completed" | "failed"),
    })
}

#[cfg(test)]
mod tests;
