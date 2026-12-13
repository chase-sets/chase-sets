use crate::{PageOutcome, Replay, ReplayEvent};
use std::time::Duration;

pub struct JobEvent {
    pub sequence: u64,
    pub name: String,
    pub json: String,
    pub terminal: bool,
}

pub struct JobSnapshot {
    pub json: String,
    pub terminal: bool,
}

/// The already-authorized owning context loads only this job's events and snapshot.
/// The sink and source must stop promptly when their connection or request is cancelled.
pub trait EventPageSource: Send {
    type Error: Send;

    fn cancelled(&self) -> bool;

    fn load_events(
        &mut self,
        after_sequence: u64,
    ) -> impl Future<Output = Result<Vec<JobEvent>, Self::Error>> + Send;

    fn supports_snapshot(&self) -> bool;

    fn checks_terminal_snapshot(&self) -> bool;

    /// Return no snapshot when the incumbent would treat its value as absent.
    fn load_snapshot(
        &mut self,
    ) -> impl Future<Output = Result<Option<JobSnapshot>, Self::Error>> + Send;

    /// A wake-aware source waits at this cursor; a polling source sleeps for `poll`.
    fn wait(
        &mut self,
        after_sequence: u64,
        poll: Duration,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

/// The transport owns backpressure and wakes a pending write on disconnect.
pub trait FrameSink<E>: Send {
    fn write(&mut self, frame: String) -> impl Future<Output = Result<(), E>> + Send;
}

impl<E, W, F> FrameSink<E> for W
where
    W: FnMut(String) -> F + Send,
    F: Future<Output = Result<(), E>> + Send,
{
    fn write(&mut self, frame: String) -> impl Future<Output = Result<(), E>> + Send {
        self(frame)
    }
}

struct TimedSink<W, C> {
    sink: W,
    clock: C,
    last_write: u64,
}

impl<E: Send, W: FrameSink<E>, C: FnMut() -> u64 + Send> FrameSink<E> for TimedSink<W, C> {
    async fn write(&mut self, frame: String) -> Result<(), E> {
        self.sink.write(frame).await?;
        self.last_write = (self.clock)();
        Ok(())
    }
}

pub struct StreamTiming {
    poll: Duration,
    keepalive: Duration,
}

impl StreamTiming {
    pub fn new(poll_ms: Option<u64>, keepalive_ms: Option<u64>) -> Self {
        let poll_ms = poll_ms.unwrap_or(500).max(100);
        Self {
            poll: Duration::from_millis(poll_ms),
            keepalive: Duration::from_millis(keepalive_ms.unwrap_or(15_000).max(poll_ms)),
        }
    }
}

/// The caller owns the transport and permit and drops them on every exit.
/// Use a monotonic clock for elapsed milliseconds since the last accepted frame.
pub async fn pump_events<S: EventPageSource>(
    mut replay: Replay,
    timing: StreamTiming,
    source: &mut S,
    mut now_ms: impl FnMut() -> u64 + Send,
    write: impl FrameSink<S::Error>,
) -> Result<(), S::Error> {
    let mut sink = TimedSink {
        last_write: now_ms(),
        clock: now_ms,
        sink: write,
    };
    while !source.cancelled() {
        let events = source.load_events(replay.after_sequence()).await?;
        if source.cancelled() {
            return Ok(());
        }
        let events = events
            .iter()
            .map(|event| ReplayEvent {
                sequence: event.sequence,
                name: &event.name,
                json: &event.json,
                terminal: event.terminal,
            })
            .collect::<Vec<_>>();
        let outcome = replay.write_page(&events, source, &mut sink).await?;
        match outcome {
            PageOutcome::Close => return Ok(()),
            PageOutcome::Continue => continue,
            PageOutcome::Idle => {}
        }

        if source.supports_snapshot()
            && source.checks_terminal_snapshot()
            && source
                .load_snapshot()
                .await?
                .is_some_and(|snapshot| snapshot.terminal)
        {
            return Ok(());
        }
        if source.cancelled() {
            return Ok(());
        }
        if Duration::from_millis((sink.clock)().saturating_sub(sink.last_write)) >= timing.keepalive
        {
            sink.write(": keepalive\n\n".into()).await?;
        }
        if source.cancelled() {
            return Ok(());
        }

        source.wait(replay.after_sequence(), timing.poll).await?;
        replay.waited_for_events();
    }
    Ok(())
}

#[cfg(test)]
#[path = "pump_tests.rs"]
mod tests;
