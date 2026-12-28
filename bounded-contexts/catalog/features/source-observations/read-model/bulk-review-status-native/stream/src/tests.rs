use super::*;
use catalog_observation_bulk_review_status::{STATUS_SQL, read::ReadParam};
use chase_sets_durable_job_stream::EventHistoryError;
use serde_json::json;
use std::task::{Context, Poll, Waker};

const OWNER: Owner<'static> = Owner {
    tenant: "tenant_fixture",
    account: "account_fixture",
    user: "user_fixture",
};
const JOB: &str = "job/with%cursor";
const EVENT_PAGE_SQL: &str = "SELECT sequence, event_name, snapshot, created_at \
    FROM catalog_source_observation_bulk_review_job_events \
    WHERE job_id = $1 AND sequence > $2 ORDER BY sequence ASC LIMIT 100";

fn current(status: &str) -> Value {
    json!({
        "job_id": JOB,
        "job_kind": "reject",
        "status": status,
        "payload": { "action": "reject", "scope": {}, "selectionMode": "ids", "observationIds": ["obs"], "reason": "current" },
        "event_context": {
            "tenantId": OWNER.tenant,
            "audit": { "forAccountId": OWNER.account, "performedByUserId": OWNER.user }
        }
    })
}

fn event(sequence: i32, status: &str) -> StoredJobEvent<Value> {
    StoredJobEvent {
        sequence,
        event_name: "status".into(),
        snapshot: json!({"jobId": JOB, "status": status, "reason": "persisted", "result": null}),
        created_at: "2026-12-10T00:00:00.000Z".into(),
    }
}

struct RecordingIo {
    current: Option<Value>,
    events: Vec<StoredJobEvent<Value>>,
    status_reads: usize,
    pages: Vec<i32>,
    cancelled: bool,
}

impl RecordingIo {
    fn new(current: Option<Value>, events: Vec<StoredJobEvent<Value>>) -> Self {
        Self {
            current,
            events,
            status_reads: 0,
            pages: vec![],
            cancelled: false,
        }
    }
}

impl ReadEventPage for RecordingIo {
    type Snapshot = Value;
    type Error = &'static str;

    async fn select_event_page(
        &mut self,
        statement: &str,
        job_id: &str,
        after_sequence: i32,
    ) -> Result<Vec<StoredJobEvent<Value>>, Self::Error> {
        assert_eq!(
            statement.split_whitespace().collect::<Vec<_>>(),
            EVENT_PAGE_SQL.split_whitespace().collect::<Vec<_>>(),
        );
        assert_eq!(job_id, JOB);
        self.pages.push(after_sequence);
        Ok(self
            .events
            .iter()
            .filter(|row| row.sequence > after_sequence)
            .take(100)
            .map(|row| StoredJobEvent {
                sequence: row.sequence,
                event_name: row.event_name.clone(),
                snapshot: row.snapshot.clone(),
                created_at: row.created_at.clone(),
            })
            .collect())
    }
}

impl ObservationReplayIo for RecordingIo {
    async fn select_current(&mut self, read: &Read) -> Result<Option<Value>, Self::Error> {
        assert_eq!(read.sql(), STATUS_SQL);
        assert_eq!(read.params(), &[ReadParam::Text(JOB.into())]);
        self.status_reads += 1;
        Ok(self.current.clone())
    }

    fn cancelled(&self) -> bool {
        self.cancelled
    }

    async fn wait_for_job(&mut self, _: &str, _: Duration) -> Result<(), Self::Error> {
        panic!("finite replay must not wait")
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("recording I/O must not block"),
    }
}

#[test]
fn absent_foreign_and_merge_candidate_jobs_never_admit_history() {
    let mut sibling = current("running");
    sibling["job_kind"] = json!("merge-candidate-defer");
    let mut wrong_id = current("running");
    wrong_id["job_id"] = json!("different");
    let mut foreign_tenant = current("running");
    foreign_tenant["event_context"]["tenantId"] = json!("foreign");
    let mut foreign_account = current("running");
    foreign_account["event_context"]["audit"]["forAccountId"] = json!("foreign");
    let mut foreign_user = current("running");
    foreign_user["event_context"]["audit"]["performedByUserId"] = json!("foreign");
    for row in [
        None,
        Some(sibling),
        Some(wrong_id),
        Some(foreign_tenant),
        Some(foreign_account),
        Some(foreign_user),
    ] {
        let mut io = RecordingIo::new(row, vec![event(1, "completed")]);
        assert!(
            ready(ObservationReplay::admit(OWNER, JOB, &mut io))
                .unwrap()
                .is_none()
        );
        assert_eq!(io.status_reads, 1);
        assert!(io.pages.is_empty());
    }
}

#[test]
fn resume_uses_persisted_frames_through_first_terminal_event() {
    for (header, query, after, first) in [
        (Some("job-event:4"), Some("5"), 4, 5),
        (None, Some("3"), 3, 4),
        (Some("invalid"), Some("5"), 0, 3),
    ] {
        let mut io = RecordingIo::new(
            Some(current("completed")),
            vec![
                event(3, "running"),
                event(4, "running"),
                event(5, "failed"),
                event(6, "completed"),
            ],
        );
        io.events[2].snapshot = json!(io.events[2].snapshot.to_string());
        let scope = ready(ObservationReplay::admit(OWNER, JOB, &mut io))
            .unwrap()
            .unwrap();
        assert_eq!(
            scope.connection_key(),
            "account:account_fixture:user:user_fixture"
        );
        let mut frames = vec![];
        ready(scope.pump(
            &mut io,
            header,
            query,
            || 0,
            |frame| {
                frames.push(frame);
                std::future::ready(Ok(()))
            },
        ))
        .unwrap();
        assert_eq!(io.status_reads, 1);
        assert_eq!(io.pages, [after]);
        assert_eq!(frames.len(), (6 - first) as usize);
        for (sequence, frame) in (first..=5).zip(frames) {
            let prefix = format!("id: {sequence}\nevent: status\ndata: ");
            let payload = frame
                .strip_prefix(&prefix)
                .unwrap()
                .strip_suffix("\n\n")
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(payload).unwrap(),
                event(sequence, if sequence == 5 { "failed" } else { "running" }).snapshot,
            );
        }
    }
}

#[test]
fn exhausted_terminal_replay_checks_the_current_job_row_without_emitting() {
    let mut io = RecordingIo::new(Some(current("completed")), vec![event(5, "completed")]);
    let scope = ready(ObservationReplay::admit(OWNER, JOB, &mut io))
        .unwrap()
        .unwrap();
    ready(scope.pump(
        &mut io,
        None,
        Some("5"),
        || 0,
        |_| -> std::future::Ready<Result<(), _>> {
            panic!("already-consumed history must not produce a frame")
        },
    ))
    .unwrap();
    assert_eq!(io.status_reads, 2);
    assert_eq!(io.pages, [5]);
}

#[test]
fn backpressure_uses_current_scoped_status_at_end_of_actual_page() {
    let mut io = RecordingIo::new(
        Some(current("completed")),
        (1..=254)
            .map(|sequence| event(sequence, "running"))
            .collect(),
    );
    let scope = ready(ObservationReplay::admit(OWNER, JOB, &mut io))
        .unwrap()
        .unwrap();
    let mut frames = vec![];
    ready(scope.pump(
        &mut io,
        None,
        None,
        || 0,
        |frame| {
            frames.push(frame);
            std::future::ready(Ok(()))
        },
    ))
    .unwrap();
    assert_eq!(io.status_reads, 2);
    assert_eq!(io.pages, [0, 100, 200]);
    assert_eq!(frames.len(), 251);
    let data = frames[250]
        .strip_prefix("id: 254\nevent: sync.required\ndata: ")
        .unwrap()
        .strip_suffix("\n\n")
        .unwrap();
    let sync = serde_json::from_str::<Value>(data).unwrap();
    assert_eq!(sync["kind"], "sync.required");
    assert_eq!(sync["reason"], "replay-backpressure");
    assert_eq!(sync["snapshot"]["reason"], "current");
    assert_eq!(sync["snapshot"]["status"], "completed");
    assert_eq!(sync["snapshot"]["jobId"], JOB);
}

#[test]
fn oversized_cursor_never_restarts_or_reads_history() {
    let mut io = RecordingIo::new(Some(current("completed")), vec![event(5, "completed")]);
    let scope = ready(ObservationReplay::admit(OWNER, JOB, &mut io))
        .unwrap()
        .unwrap();
    assert_eq!(
        ready(scope.pump(
            &mut io,
            Some("2147483648"),
            None,
            || 0,
            |_| -> std::future::Ready<Result<(), _>> {
                panic!("out of range cursor must not restart history")
            }
        )),
        Err(StoredEventStreamError::History(
            EventHistoryError::CursorOutOfRange
        )),
    );
    assert!(io.pages.is_empty());
}

#[test]
fn mismatched_persisted_job_fails_before_writing_any_of_the_page() {
    let mut bad = event(5, "completed");
    bad.snapshot["jobId"] = json!("foreign");
    let mut io = RecordingIo::new(Some(current("completed")), vec![event(4, "running"), bad]);
    let scope = ready(ObservationReplay::admit(OWNER, JOB, &mut io))
        .unwrap()
        .unwrap();
    assert_eq!(
        ready(scope.pump(
            &mut io,
            None,
            None,
            || 0,
            |_| -> std::future::Ready<Result<(), _>> {
                panic!("invalid page must not produce a frame")
            }
        )),
        Err(StoredEventStreamError::Presentation(
            ReplayError::InvalidEvent
        )),
    );
    assert_eq!(io.pages, [0]);
}
