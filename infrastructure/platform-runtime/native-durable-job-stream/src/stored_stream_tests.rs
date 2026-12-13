use super::*;
use crate::StoredJobEvent;
use std::{
    collections::VecDeque,
    task::{Context, Poll, Waker},
};

const JOB: &str = "inventory-job'07";
const TABLE: &str = "inventory_import_batch_job_events";
const OPEN: &str = r#"{"status":"running","progress":{"completed":1}}"#;
const DONE: &str = r#"{"status":"completed","progress":{"completed":2}}"#;

#[derive(Debug, PartialEq, Eq)]
enum Call {
    Read(String, i32),
    Snapshot(String),
    Wait(String, u64, Duration),
}

#[derive(Default)]
struct Session {
    pages: VecDeque<Result<Vec<StoredJobEvent<&'static str>>, &'static str>>,
    snapshot: Option<&'static str>,
    calls: Vec<Call>,
    cancelled: bool,
}

impl ReadEventPage for Session {
    type Snapshot = &'static str;
    type Error = &'static str;

    async fn select_event_page(
        &mut self,
        statement: &str,
        job_id: &str,
        after_sequence: i32,
    ) -> Result<Vec<StoredJobEvent<Self::Snapshot>>, Self::Error> {
        assert_eq!(
            statement.split_whitespace().collect::<Vec<_>>().join(" "),
            "SELECT sequence, event_name, snapshot, created_at FROM inventory_import_batch_job_events WHERE job_id = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT 100"
        );
        self.calls.push(Call::Read(job_id.into(), after_sequence));
        self.pages.pop_front().expect("unexpected second read")
    }
}

impl StoredEventStreamSession for Session {
    fn cancelled(&self) -> bool {
        self.cancelled
    }

    fn supports_snapshot(&self) -> bool {
        true
    }

    fn checks_terminal_snapshot(&self) -> bool {
        true
    }

    async fn load_current_snapshot(
        &mut self,
        job_id: &str,
    ) -> Result<Option<Self::Snapshot>, Self::Error> {
        self.calls.push(Call::Snapshot(job_id.into()));
        Ok(self.snapshot)
    }

    async fn wait_for_events(
        &mut self,
        job_id: &str,
        after_sequence: u64,
        poll: Duration,
    ) -> Result<(), Self::Error> {
        self.calls
            .push(Call::Wait(job_id.into(), after_sequence, poll));
        Ok(())
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("recording stream must finish immediately"),
    }
}

fn row(sequence: i32, snapshot: &'static str) -> StoredJobEvent<&'static str> {
    StoredJobEvent {
        sequence,
        event_name: "status".into(),
        snapshot,
        created_at: "2026-12-02T12:00:00.000Z".into(),
    }
}

fn present(snapshot: &str) -> Result<JobSnapshot, &'static str> {
    Ok(JobSnapshot {
        json: snapshot.into(),
        terminal: snapshot == DONE,
    })
}

#[test]
fn same_authorized_job_is_used_for_history_snapshot_and_wake_until_terminal_event() {
    let history = EventHistory::new(TABLE).unwrap();
    let stream = StoredEventStream::new(&history, JOB);
    let mut session = Session {
        pages: [Ok(vec![row(4, OPEN)]), Ok(vec![]), Ok(vec![row(5, DONE)])].into(),
        snapshot: Some(OPEN),
        ..Session::default()
    };
    let mut frames = Vec::new();
    let result = ready(stream.pump(
        Replay::new(3, None, None),
        StreamTiming::new(None, None),
        &mut session,
        present,
        || 0,
        |frame| {
            frames.push(frame);
            std::future::ready(Ok(()))
        },
    ));
    assert_eq!(result, Ok(()));
    assert_eq!(
        session.calls,
        [
            Call::Read(JOB.into(), 3),
            Call::Read(JOB.into(), 4),
            Call::Snapshot(JOB.into()),
            Call::Wait(JOB.into(), 4, Duration::from_millis(500)),
            Call::Read(JOB.into(), 4),
        ]
    );
    assert_eq!(
        frames.concat(),
        include_str!("../../durable-job-stored-stream-parity.txt").replace("\r\n", "\n") + "\n"
    );
}

#[test]
fn invalid_history_never_becomes_a_frame_or_idle_read() {
    let history = EventHistory::new(TABLE).unwrap();
    let stream = StoredEventStream::new(&history, JOB);
    for (cursor, pages, expected, queries) in [
        (
            i32::MAX as u64 + 1,
            [].into(),
            EventHistoryError::CursorOutOfRange,
            vec![],
        ),
        (
            3,
            [Ok(vec![row(3, OPEN)])].into(),
            EventHistoryError::InvalidPage,
            vec![Call::Read(JOB.into(), 3)],
        ),
        (
            3,
            [Err("storage read")].into(),
            EventHistoryError::Read("storage read"),
            vec![Call::Read(JOB.into(), 3)],
        ),
    ] {
        let mut session = Session {
            pages,
            ..Session::default()
        };
        let result = ready(stream.pump(
            Replay::new(cursor, None, None),
            StreamTiming::new(None, None),
            &mut session,
            |_| panic!("must not present an invalid page"),
            || 0,
            async |_| panic!("must not write an invalid page"),
        ));
        assert_eq!(result, Err(StoredEventStreamError::History(expected)));
        assert_eq!(session.calls, queries);
    }
}

#[test]
fn cancelled_stream_and_rejected_sink_do_not_read_or_poll_again() {
    let history = EventHistory::new(TABLE).unwrap();
    let stream = StoredEventStream::new(&history, JOB);
    for cancelled in [true, false] {
        let mut session = Session {
            pages: [Ok(vec![row(4, OPEN)])].into(),
            cancelled,
            ..Session::default()
        };
        let result = ready(stream.pump(
            Replay::new(3, None, None),
            StreamTiming::new(None, None),
            &mut session,
            present,
            || 0,
            |_| std::future::ready(Err("closed sink")),
        ));
        if cancelled {
            assert_eq!(result, Ok(()));
            assert!(session.calls.is_empty());
        } else {
            assert_eq!(result, Err(StoredEventStreamError::Write("closed sink")));
            assert_eq!(session.calls, [Call::Read(JOB.into(), 3)]);
        }
    }
}
