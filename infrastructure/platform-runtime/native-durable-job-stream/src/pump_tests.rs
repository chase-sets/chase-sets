use super::*;
use std::cell::Cell;
use std::collections::VecDeque;
use std::future::ready as immediate;
use std::task::{Context, Poll, Waker};

#[derive(Default)]
struct Source {
    pages: VecDeque<Vec<JobEvent>>,
    reads: Vec<u64>,
    waits: Vec<(u64, Duration)>,
    snapshot_reads: usize,
    snapshots: VecDeque<Option<JobSnapshot>>,
    checks_terminal: bool,
    stop_after_wait: bool,
    cancel_on_page: bool,
    cancel_on_snapshot: bool,
    cancelled: bool,
}

impl EventPageSource for Source {
    type Error = &'static str;

    fn cancelled(&self) -> bool {
        self.cancelled
    }

    async fn load_events(&mut self, after_sequence: u64) -> Result<Vec<JobEvent>, Self::Error> {
        self.reads.push(after_sequence);
        self.cancelled |= self.cancel_on_page;
        self.pages.pop_front().ok_or("unexpected read")
    }

    fn supports_snapshot(&self) -> bool {
        true
    }

    fn checks_terminal_snapshot(&self) -> bool {
        self.checks_terminal
    }

    async fn load_snapshot(&mut self) -> Result<Option<JobSnapshot>, Self::Error> {
        self.snapshot_reads += 1;
        self.cancelled |= self.cancel_on_snapshot;
        self.snapshots.pop_front().ok_or("unexpected snapshot")
    }

    async fn wait(&mut self, after_sequence: u64, poll: Duration) -> Result<(), Self::Error> {
        self.waits.push((after_sequence, poll));
        self.cancelled |= self.stop_after_wait;
        Ok(())
    }
}

#[test]
fn disconnect_during_page_read_does_not_expose_the_late_page() {
    let mut source = Source {
        pages: [vec![event(1, true)]].into(),
        cancel_on_page: true,
        ..Default::default()
    };
    let result = ready(pump_events(
        Replay::new(0, None, None),
        StreamTiming::new(None, None),
        &mut source,
        || 0,
        |_| immediate(Err("wrote to a disconnected sink")),
    ));
    assert_eq!(result, Ok(()));
    assert_eq!(source.reads, [0]);
    assert_eq!(source.snapshot_reads, 0);
    assert!(source.waits.is_empty());
}

#[test]
fn disconnect_during_idle_snapshot_never_starts_another_wait() {
    let mut source = Source {
        pages: [vec![]].into(),
        snapshots: [None].into(),
        checks_terminal: true,
        cancel_on_snapshot: true,
        ..Default::default()
    };
    let result = ready(pump_events(
        Replay::new(4, None, None),
        StreamTiming::new(None, None),
        &mut source,
        || 0,
        async |_| panic!("idle disconnected sink must not emit"),
    ));
    assert_eq!(result, Ok(()));
    assert_eq!(source.reads, [4]);
    assert_eq!(source.snapshot_reads, 1);
    assert!(source.waits.is_empty());
}

#[test]
fn disconnect_during_replay_snapshot_does_not_send_sync_or_fallback() {
    for snapshot in [
        None,
        Some(JobSnapshot {
            json: "\"latest\"".into(),
            terminal: false,
        }),
    ] {
        let mut source = Source {
            pages: [vec![event(1, false), event(2, true)]].into(),
            snapshots: [snapshot].into(),
            cancel_on_snapshot: true,
            ..Default::default()
        };
        let mut frames = Vec::new();
        let result = ready(pump_events(
            Replay::new(0, Some(1), None),
            StreamTiming::new(None, None),
            &mut source,
            || 0,
            |frame| {
                frames.push(frame);
                immediate(Ok(()))
            },
        ));
        assert_eq!(result, Ok(()));
        assert_eq!(frames, ["id: 1\nevent: status\ndata: \"open\"\n\n"]);
        assert_eq!(source.reads, [0]);
        assert_eq!(source.snapshot_reads, 1);
        assert!(source.waits.is_empty());
    }
}

fn event(sequence: u64, terminal: bool) -> JobEvent {
    JobEvent {
        sequence,
        terminal,
        name: "status".into(),
        json: if terminal { "\"done\"" } else { "\"open\"" }.into(),
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(output) => output,
        Poll::Pending => panic!("recording source and sink do not block"),
    }
}

#[test]
fn catches_up_without_waiting_and_carries_the_budget_across_pages() {
    let mut source = Source {
        pages: [vec![event(3, false)], vec![event(4, false), event(5, true)]].into(),
        snapshots: [Some(JobSnapshot {
            json: "\"latest\"".into(),
            terminal: false,
        })]
        .into(),
        ..Default::default()
    };
    let mut frames = Vec::new();
    let result = ready(pump_events(
        Replay::new(2, Some(1), None),
        StreamTiming::new(None, None),
        &mut source,
        || 0,
        |frame| {
            frames.push(frame);
            immediate(Ok(()))
        },
    ));
    assert_eq!(result, Ok(()));
    assert_eq!(source.reads, [2, 3]);
    assert!(source.waits.is_empty());
    assert_eq!(source.snapshot_reads, 1);
    assert_eq!(
        frames,
        [
            "id: 3\nevent: status\ndata: \"open\"\n\n",
            "id: 5\nevent: sync.required\ndata: {\"kind\":\"sync.required\",\"reason\":\"replay-backpressure\",\"snapshot\":\"latest\"}\n\n",
        ]
    );
}

#[test]
fn idle_keepalive_precedes_wait_and_wait_resets_the_budget_not_the_cursor() {
    let mut source = Source {
        pages: [
            vec![event(1, false)],
            vec![event(1, false)],
            vec![event(2, true)],
        ]
        .into(),
        ..Default::default()
    };
    let clock = Cell::new(0u64);
    let mut frames = Vec::new();
    let result = ready(pump_events(
        Replay::new(0, Some(1), None),
        StreamTiming::new(Some(2), Some(3)),
        &mut source,
        move || {
            let now = clock.get();
            clock.set(now + 100);
            now
        },
        |frame| {
            frames.push(frame);
            immediate(Ok(()))
        },
    ));
    assert_eq!(result, Ok(()));
    assert_eq!(source.reads, [0, 1, 1]);
    assert_eq!(source.waits, [(1, Duration::from_millis(100))]);
    assert_eq!(source.snapshot_reads, 0);
    assert_eq!(
        frames,
        [
            "id: 1\nevent: status\ndata: \"open\"\n\n",
            ": keepalive\n\n",
            "id: 2\nevent: status\ndata: \"done\"\n\n",
        ]
    );
}

#[test]
fn closes_on_an_idle_terminal_snapshot_before_keepalive_or_wait() {
    let mut source = Source {
        pages: [vec![]].into(),
        snapshots: [Some(JobSnapshot {
            json: "\"done\"".into(),
            terminal: true,
        })]
        .into(),
        checks_terminal: true,
        ..Default::default()
    };
    assert_eq!(
        ready(pump_events(
            Replay::new(7, None, None),
            StreamTiming::new(None, None),
            &mut source,
            || 0,
            async |_| panic!("terminal snapshot must not emit"),
        )),
        Ok(())
    );
    assert_eq!(source.reads, [7]);
    assert_eq!(source.snapshot_reads, 1);
    assert!(source.waits.is_empty());
}

#[test]
fn cancellation_stops_the_next_read_and_sink_failure_never_enters_wait() {
    let mut cancelled = Source {
        pages: [vec![]].into(),
        stop_after_wait: true,
        ..Default::default()
    };
    assert_eq!(
        ready(pump_events(
            Replay::new(7, None, None),
            StreamTiming::new(None, None),
            &mut cancelled,
            || 0,
            async |_| panic!("idle closed sink"),
        )),
        Ok(())
    );
    assert_eq!(cancelled.reads, [7]);
    assert_eq!(cancelled.waits, [(7, Duration::from_millis(500))]);

    let mut disconnected = Source {
        pages: [vec![event(1, false)]].into(),
        ..Default::default()
    };
    assert_eq!(
        ready(pump_events(
            Replay::new(0, None, None),
            StreamTiming::new(None, None),
            &mut disconnected,
            || 0,
            |_| immediate(Err("sink disconnected")),
        )),
        Err("sink disconnected")
    );
    assert_eq!(disconnected.reads, [0]);
    assert!(disconnected.waits.is_empty());
}
