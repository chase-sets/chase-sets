use crate::{
    EventHistory, EventHistoryError, EventPageSource, FrameSink, JobEvent, JobSnapshot,
    ReadEventPage, Replay, StreamTiming, pump_events,
};
use std::time::Duration;

/// The host supplies the context's authorized read session, visibility-checked
/// snapshot and cancellable wake or poll. This opens no connection or stream.
pub trait StoredEventStreamSession: ReadEventPage {
    fn cancelled(&self) -> bool;
    fn supports_snapshot(&self) -> bool;
    fn checks_terminal_snapshot(&self) -> bool;

    fn load_current_snapshot(
        &mut self,
        job_id: &str,
    ) -> impl Future<Output = Result<Option<Self::Snapshot>, Self::Error>> + Send;

    fn wait_for_events(
        &mut self,
        job_id: &str,
        after_sequence: u64,
        poll: Duration,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

#[derive(Debug, PartialEq, Eq)]
pub enum StoredEventStreamError<E> {
    History(EventHistoryError<E>),
    Snapshot(E),
    Presentation(E),
    Wait(E),
    Write(E),
}

pub struct StoredEventStream<'a> {
    history: &'a EventHistory,
    authorized_job_id: &'a str,
}

impl<'a> StoredEventStream<'a> {
    /// Bind one job after the owning route has checked that the actor can read it.
    /// The caller still owns HTTP admission, the connection lease and the sink.
    pub fn new(history: &'a EventHistory, authorized_job_id: &'a str) -> Self {
        Self {
            history,
            authorized_job_id,
        }
    }

    pub async fn pump<R: StoredEventStreamSession>(
        &self,
        replay: Replay,
        timing: StreamTiming,
        session: &mut R,
        present: impl FnMut(R::Snapshot) -> Result<JobSnapshot, R::Error> + Send,
        now_ms: impl FnMut() -> u64 + Send,
        write: impl FrameSink<R::Error>,
    ) -> Result<(), StoredEventStreamError<R::Error>> {
        let mut source = StoredSource {
            history: self.history,
            job_id: self.authorized_job_id,
            session,
            present,
        };
        pump_events(replay, timing, &mut source, now_ms, MappedSink(write)).await
    }
}

struct MappedSink<W>(W);

impl<E: Send, W: FrameSink<E>> FrameSink<StoredEventStreamError<E>> for MappedSink<W> {
    async fn write(&mut self, frame: String) -> Result<(), StoredEventStreamError<E>> {
        self.0
            .write(frame)
            .await
            .map_err(StoredEventStreamError::Write)
    }
}

struct StoredSource<'a, R, P> {
    history: &'a EventHistory,
    job_id: &'a str,
    session: &'a mut R,
    present: P,
}

impl<R, P> EventPageSource for StoredSource<'_, R, P>
where
    R: StoredEventStreamSession,
    P: FnMut(R::Snapshot) -> Result<JobSnapshot, R::Error> + Send,
{
    type Error = StoredEventStreamError<R::Error>;

    fn cancelled(&self) -> bool {
        self.session.cancelled()
    }

    async fn load_events(&mut self, after_sequence: u64) -> Result<Vec<JobEvent>, Self::Error> {
        self.history
            .list(self.session, self.job_id, after_sequence)
            .await
            .map_err(StoredEventStreamError::History)?
            .into_iter()
            .map(|row| {
                let snapshot =
                    (self.present)(row.snapshot).map_err(StoredEventStreamError::Presentation)?;
                Ok(JobEvent {
                    sequence: row.sequence as u64,
                    name: row.event_name,
                    json: snapshot.json,
                    terminal: snapshot.terminal,
                })
            })
            .collect()
    }

    fn supports_snapshot(&self) -> bool {
        self.session.supports_snapshot()
    }

    fn checks_terminal_snapshot(&self) -> bool {
        self.session.checks_terminal_snapshot()
    }

    async fn load_snapshot(&mut self) -> Result<Option<JobSnapshot>, Self::Error> {
        self.session
            .load_current_snapshot(self.job_id)
            .await
            .map_err(StoredEventStreamError::Snapshot)?
            .map(&mut self.present)
            .transpose()
            .map_err(StoredEventStreamError::Presentation)
    }

    async fn wait(&mut self, after_sequence: u64, poll: Duration) -> Result<(), Self::Error> {
        self.session
            .wait_for_events(self.job_id, after_sequence, poll)
            .await
            .map_err(StoredEventStreamError::Wait)
    }
}

#[cfg(test)]
#[path = "stored_stream_tests.rs"]
mod tests;
