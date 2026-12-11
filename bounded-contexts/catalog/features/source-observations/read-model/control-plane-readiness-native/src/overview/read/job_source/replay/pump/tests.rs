use std::{collections::VecDeque, future::ready};

use chase_sets_durable_job_stream::StoredJobEvent;
use serde_json::{json, value::to_raw_value};

use super::super::super::tests::{DetailRead, now, parse, row, run, scope};
use super::*;
use crate::overview::read::{JobScope, job_source::IntegrationJobReads};

const ID: &str = "job/%+";
type Event = StoredJobEvent<Box<RawValue>>;

#[derive(Default)]
struct Io {
    pages: VecDeque<Vec<Event>>,
    snapshots: VecDeque<Option<Row>>,
    calls: Vec<Call>,
    cancel_on_wait: bool,
    cancelled: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Call {
    Events(i32),
    Snapshot,
    Wait(u64, Duration),
}

impl ReadEventPage for Io {
    type Snapshot = Box<RawValue>;
    type Error = &'static str;

    async fn select_event_page(
        &mut self,
        statement: &str,
        id: &str,
        after: i32,
    ) -> Result<Vec<Event>, Self::Error> {
        assert_eq!(id, ID);
        assert!(statement.contains("FROM catalog_source_observation_integration_job_events"));
        self.calls.push(Call::Events(after));
        self.pages.pop_front().ok_or("unexpected history read")
    }
}

impl IntegrationReplayIo for Io {
    fn cancelled(&self) -> bool {
        self.cancelled
    }

    async fn read_current_job(
        &mut self,
        statement: &str,
        id: &str,
    ) -> Result<Option<Row>, Self::Error> {
        assert_eq!(id, ID);
        assert!(statement.ends_with(
            "FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1"
        ));
        self.calls.push(Call::Snapshot);
        self.snapshots.pop_front().ok_or("unexpected detail read")
    }

    async fn wait_for_job(
        &mut self,
        id: &str,
        after: u64,
        poll: Duration,
    ) -> Result<(), Self::Error> {
        assert_eq!(id, ID);
        self.calls.push(Call::Wait(after, poll));
        self.cancelled = self.cancel_on_wait;
        Ok(())
    }
}

fn admit(scope: &JobScope) -> IntegrationReplay<'_> {
    run(IntegrationReplay::admit(
        &IntegrationJobReads::from_installed_extensions(false),
        DetailRead(Ok(vec![parse(row(ID))])),
        ID,
        scope,
        now,
    ))
    .unwrap()
    .unwrap()
}

fn event(sequence: i32, status: &str, result: Value) -> Event {
    StoredJobEvent {
        sequence,
        event_name: "job.status".into(),
        snapshot: to_raw_value(&json!({"jobId": ID, "status": status, "result": result})).unwrap(),
        created_at: "2026-12-10T12:00:01.123Z".into(),
    }
}

#[test]
fn prefers_resume_header_and_closes_at_the_first_terminal_event() {
    let scope = scope();
    let stream = admit(&scope);
    let pretty_snapshot = RawValue::from_string(
        "{\n  \"jobId\": \"job/%+\",\n  \"status\": \"running\",\n  \"result\": null\n}".into(),
    )
    .unwrap();
    let mut io = Io {
        pages: [vec![
            Event {
                snapshot: pretty_snapshot,
                ..event(8, "running", Value::Null)
            },
            event(10, "completed", json!({"accepted": 1})),
            event(11, "running", Value::Null),
        ]]
        .into(),
        ..Default::default()
    };
    let mut frames = Vec::new();
    run(stream.pump(
        &mut io,
        Some("job-event:7"),
        Some("1"),
        || 0,
        now,
        |frame| {
            frames.push(frame);
            ready(Ok(()))
        },
    ))
    .unwrap();
    assert_eq!(io.calls, [Call::Events(7)]);
    assert_eq!(frames.len(), 2);
    assert!(frames[0].starts_with("id: 8\nevent: job.status\ndata: "));
    assert_eq!(frames[0].lines().count(), 4);
    assert!(frames[1].starts_with("id: 10\nevent: job.status\ndata: "));
    assert!(frames[1].contains(r#""result":{"accepted":1}"#));
}

#[test]
fn waits_at_the_current_cursor_and_ends_on_the_admitted_terminal_snapshot() {
    let scope = scope();
    let stream = admit(&scope);
    let mut done = row(ID);
    done["status"] = json!("completed");
    let mut io = Io {
        pages: [vec![], vec![]].into(),
        snapshots: [Some(parse(row(ID))), Some(parse(done))].into(),
        ..Default::default()
    };
    let mut frames = Vec::new();
    let mut ticks = [0, 15_000, 15_001].into_iter();
    run(stream.pump(
        &mut io,
        None,
        Some("6"),
        || ticks.next().unwrap(),
        now,
        |frame| {
            frames.push(frame);
            ready(Ok(()))
        },
    ))
    .unwrap();
    assert_eq!(
        io.calls,
        [
            Call::Events(6),
            Call::Snapshot,
            Call::Wait(6, Duration::from_millis(500)),
            Call::Events(6),
            Call::Snapshot,
        ]
    );
    assert_eq!(frames, [": keepalive\n\n"]);
}

#[test]
fn only_substitutes_a_reauthorized_snapshot_under_replay_pressure() {
    let scope = scope();
    let stream = admit(&scope);
    for foreign in [false, true] {
        let mut current = row(ID);
        if foreign {
            current["event_context"]["audit"]["forAccountId"] = json!("other");
            current["payload"] = json!("private and not even decodable");
        }
        let mut io = Io {
            pages: [vec![
                event(4, "running", json!({"large": "x".repeat(256 * 1024)})),
                event(5, "failed", Value::Null),
            ]]
            .into(),
            // Both events exceed the shared budget if the first is emitted.
            snapshots: [Some(parse(current.clone())), Some(parse(current))].into(),
            ..Default::default()
        };
        let mut frames = Vec::new();
        run(stream.pump(
            &mut io,
            None,
            Some("3"),
            || 0,
            now,
            |frame| {
                frames.push(frame);
                ready(Ok(()))
            },
        ))
        .unwrap();
        if foreign {
            assert_eq!(io.calls, [Call::Events(3), Call::Snapshot, Call::Snapshot]);
            assert_eq!(frames.len(), 2);
            assert!(frames.iter().all(|frame| !frame.contains("sync.required")));
        } else {
            assert_eq!(io.calls, [Call::Events(3), Call::Snapshot]);
            assert_eq!(frames.len(), 1);
            assert!(frames[0].starts_with("id: 5\nevent: sync.required\ndata: "));
            let data = frames[0]
                .lines()
                .nth(2)
                .unwrap()
                .strip_prefix("data: ")
                .unwrap();
            let value: Value = from_str(data).unwrap();
            assert_eq!(value["reason"], "replay-backpressure");
            assert_eq!(value["snapshot"]["jobId"], ID);
        }
    }
}

#[test]
fn cancellation_and_transport_failure_do_not_reenter_history() {
    let scope = scope();
    let stream = admit(&scope);
    let mut io = Io {
        pages: [vec![]].into(),
        snapshots: [Some(parse(row(ID)))].into(),
        cancel_on_wait: true,
        ..Default::default()
    };
    run(stream.pump(
        &mut io,
        None,
        None,
        || 0,
        now,
        |_| ready(Err("unexpected frame")),
    ))
    .unwrap();
    assert_eq!(
        io.calls,
        [
            Call::Events(0),
            Call::Snapshot,
            Call::Wait(0, Duration::from_millis(500))
        ]
    );

    let mut io = Io {
        pages: [vec![event(1, "running", Value::Null)]].into(),
        ..Default::default()
    };
    let result = run(stream.pump(&mut io, None, None, || 0, now, |_| ready(Err("closed"))));
    assert!(matches!(result, Err(StreamFailure::Write("closed"))));
    assert_eq!(io.calls, [Call::Events(0)]);
}
