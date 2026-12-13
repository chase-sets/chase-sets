use std::{
    cell::Cell,
    future::Future,
    pin::pin,
    rc::Rc,
    task::{Context, Poll, Waker},
};

use serde_json::{Value, json};

use super::*;

const NOW: i64 = 1_796_119_200_123;
const REQUEST: PollCheckpoint<'static> = PollCheckpoint {
    key: "target.test:source",
    source: "source",
    target: "target",
    projection: "test",
    position: 9_007_199_254_740_993,
};

fn ready<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("fixture should finish synchronously"),
    }
}

#[derive(Default)]
struct Transaction {
    calls: Vec<&'static str>,
    rows: Vec<CheckpointReadyRow>,
    write_position: Option<i64>,
    waiter_position: Option<i64>,
    notice: Option<Value>,
    refuse: Option<&'static str>,
    refuse_rollback: bool,
    expire_after: Option<(&'static str, Rc<Cell<bool>>)>,
    open: bool,
}

impl Transaction {
    fn step(&mut self, step: &'static str) -> Result<(), &'static str> {
        self.calls.push(step);
        if self.refuse == Some(step) || (step == "rollback" && self.refuse_rollback) {
            Err(step)
        } else {
            if let Some((boundary, active)) = &self.expire_after
                && step == *boundary
            {
                active.set(false);
            }
            Ok(())
        }
    }
}

impl CheckpointReadyTransaction for Transaction {
    type Error = &'static str;

    fn checkpoint_ready_drained(&self) -> bool {
        !self.open
    }

    async fn begin(&mut self) -> Result<(), Self::Error> {
        self.step("begin")?;
        self.open = true;
        Ok(())
    }

    async fn upsert(
        &mut self,
        statement: &'static str,
        bindings: [CheckpointReadyBinding<'_>; 12],
    ) -> Result<Vec<CheckpointReadyRow>, Self::Error> {
        use CheckpointReadyBinding::*;
        assert_eq!(statement, RECORD);
        assert_eq!(
            bindings,
            [
                Text(REQUEST.key),
                Text(REQUEST.source),
                Text(REQUEST.target),
                Text(REQUEST.projection),
                Position(REQUEST.position),
                NullText,
                Version(1),
                Version(1),
                NullText,
                Json(r#"{"recordedBy":"projection-poll"}"#),
                Timestamp(utc_time(NOW).unwrap()),
                Timestamp(utc_time(NOW + 600_000).unwrap()),
            ]
        );
        self.write_position = Some(REQUEST.position);
        self.step("upsert")?;
        Ok(std::mem::take(&mut self.rows))
    }

    async fn execute(
        &mut self,
        statement: &'static str,
        bindings: &[CheckpointReadyBinding<'_>],
    ) -> Result<(), Self::Error> {
        use CheckpointReadyBinding::*;
        match (statement, bindings) {
            (SATISFY, [Text(key), Text(source), Position(position)]) => {
                assert_eq!((*key, *source), (REQUEST.key, REQUEST.source));
                self.waiter_position = Some(*position);
                self.step("satisfy")
            }
            (NOTIFY, [Text(channel), Text(payload)]) => {
                assert_eq!(*channel, CHANNEL);
                self.notice = Some(serde_json::from_str(payload).unwrap());
                self.step("notify")
            }
            _ => panic!("unexpected work-signal operation"),
        }
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        self.step("commit")?;
        self.open = false;
        Ok(())
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        self.step("rollback")?;
        self.open = false;
        Ok(())
    }
}

#[test]
fn failed_rollback_prevents_reuse_without_touching_the_session() {
    let mut db = Transaction {
        rows: vec![row()],
        refuse: Some("commit"),
        refuse_rollback: true,
        ..Default::default()
    };
    let error = ready(record_poll_checkpoint_ready(
        &mut db,
        REQUEST,
        || NOW,
        || true,
    ))
    .unwrap_err();
    assert_eq!(
        error.cause,
        CheckpointReadyErrorCause::CommitUnconfirmed("commit")
    );
    assert_eq!(error.rollback_failure, Some("rollback"));
    let calls = db.calls.clone();
    let next = ready(record_poll_checkpoint_ready(
        &mut db,
        REQUEST,
        || NOW,
        || true,
    ))
    .unwrap_err();
    assert_eq!(next.cause, CheckpointReadyErrorCause::DrainUnconfirmed);
    assert_eq!(db.calls, calls);
}

fn row() -> CheckpointReadyRow {
    CheckpointReadyRow {
        key: REQUEST.key.into(),
        source: REQUEST.source.into(),
        target: REQUEST.target.into(),
        projection: REQUEST.projection.into(),
        position: REQUEST.position + 4,
        cursor: Some("old-higher-cursor".into()),
        correlation_id: Some("existing-correlation".into()),
    }
}

#[test]
fn sql_matches_the_current_store_including_monotonic_upsert_and_live_waiter_fences() {
    let incumbent = include_str!("../../work-signal-store.ts");
    let readiness_columns = incumbent
        .split_once("const CHECKPOINT_READINESS_COLUMNS = `")
        .unwrap()
        .1
        .split_once('`')
        .unwrap()
        .0;
    let mut statements = incumbent
        .split_once("async recordCheckpointReady(input)")
        .unwrap()
        .1
        .split('`');
    let record = statements
        .nth(1)
        .unwrap()
        .replace("${CHECKPOINT_READINESS_COLUMNS}", readiness_columns);
    let satisfy = statements.nth(1).unwrap();
    let compact = |sql: &str| {
        sql.chars()
            .filter(|character| !character.is_ascii_whitespace())
            .collect::<String>()
    };
    assert_eq!(compact(RECORD), compact(&record));
    assert_eq!(compact(SATISFY), compact(satisfy));
    assert!(include_str!("../../work-signal-composite.ts").contains(&format!("`{NOTIFY}`")));
}

#[test]
fn notification_uses_committed_row_candidate_but_waiters_use_requested_position() {
    let mut db = Transaction {
        rows: vec![row()],
        ..Default::default()
    };
    let mut clock = [NOW, NOW + 1].into_iter();
    assert_eq!(
        ready(record_poll_checkpoint_ready(
            &mut db,
            REQUEST,
            || clock.next().unwrap(),
            || true,
        ))
        .unwrap(),
        row()
    );
    assert_eq!(db.calls, ["begin", "upsert", "satisfy", "notify", "commit"]);
    assert_eq!(db.write_position, Some(REQUEST.position));
    assert_eq!(db.waiter_position, Some(REQUEST.position));
    assert_eq!(
        db.notice,
        Some(json!({
            "schemaVersion": 1, "payloadVersion": 1, "kind": "projection.checkpoint-ready",
            "source": "platform-runtime.work-signal-store", "emittedAt": "2026-12-01T10:00:00.124Z",
            "correlationId": "existing-correlation",
            "payload": {
                "checkpointKey": REQUEST.key, "sourceContextName": REQUEST.source,
                "targetContextName": REQUEST.target, "projectionName": REQUEST.projection,
                "readyPosition": "9007199254740997", "readyCursor": "old-higher-cursor",
            },
        }))
    );
}

#[test]
fn notification_cap_is_in_bytes_and_does_not_discard_durable_readiness() {
    let mut valid = row();
    valid.correlation_id = Some(String::new());
    let base = notification(&valid, &iso_utc(NOW).unwrap()).unwrap();
    let base_len = base.len() - valid.cursor.as_ref().unwrap().len();
    let boundary = NOTIFICATION_BYTES - base_len;
    valid.cursor = Some("a".repeat(boundary));
    assert_eq!(
        notification(&valid, &iso_utc(NOW).unwrap()).unwrap().len(),
        NOTIFICATION_BYTES
    );
    valid.cursor = Some(format!("{}é", "a".repeat(boundary - 1)));
    let mut db = Transaction {
        rows: vec![valid],
        ..Default::default()
    };
    assert!(
        ready(record_poll_checkpoint_ready(
            &mut db,
            REQUEST,
            || NOW,
            || true
        ))
        .is_ok()
    );
    assert_eq!(db.calls, ["begin", "upsert", "satisfy", "commit"]);
    assert!(db.notice.is_none());
}

#[test]
fn invalid_input_or_receipt_never_satisfies_waiters_or_notifies() {
    let mut db = Transaction::default();
    assert_eq!(
        ready(record_poll_checkpoint_ready(
            &mut db,
            PollCheckpoint {
                position: -1,
                ..REQUEST
            },
            || NOW,
            || true,
        ))
        .unwrap_err()
        .cause,
        CheckpointReadyErrorCause::InvalidInput
    );
    assert_eq!(
        ready(record_poll_checkpoint_ready(
            &mut db,
            REQUEST,
            || i64::MAX,
            || true
        ))
        .unwrap_err()
        .cause,
        CheckpointReadyErrorCause::InvalidInput
    );
    assert!(db.calls.is_empty());

    for rows in [
        vec![],
        vec![row(), row()],
        vec![CheckpointReadyRow {
            position: REQUEST.position - 1,
            ..row()
        }],
        vec![CheckpointReadyRow {
            target: "wrong-target".into(),
            ..row()
        }],
    ] {
        let mut db = Transaction {
            rows,
            ..Default::default()
        };
        assert_eq!(
            ready(record_poll_checkpoint_ready(
                &mut db,
                REQUEST,
                || NOW,
                || true
            ))
            .unwrap_err()
            .cause,
            CheckpointReadyErrorCause::UnexpectedRow
        );
        assert_eq!(db.calls, ["begin", "upsert", "rollback"]);
        assert!(db.waiter_position.is_none());
        assert!(db.notice.is_none());
    }
}

#[test]
fn transaction_failures_do_not_claim_a_commit_and_report_failed_rollback() {
    use CheckpointReadyErrorCause::*;
    for (step, cause, stopped_at) in [
        ("begin", Begin("begin"), 1),
        ("upsert", Upsert("upsert"), 2),
        ("satisfy", SatisfyWaiters("satisfy"), 3),
        ("notify", Notify("notify"), 4),
        ("commit", CommitUnconfirmed("commit"), 5),
    ] {
        let mut db = Transaction {
            rows: vec![row()],
            refuse: Some(step),
            refuse_rollback: true,
            ..Default::default()
        };
        let error = ready(record_poll_checkpoint_ready(
            &mut db,
            REQUEST,
            || NOW,
            || true,
        ))
        .unwrap_err();
        assert_eq!(error.cause, cause);
        assert_eq!(
            error.rollback_failure,
            (step != "begin").then_some("rollback")
        );
        assert_eq!(
            &db.calls[..stopped_at],
            &["begin", "upsert", "satisfy", "notify", "commit"][..stopped_at]
        );
        assert_eq!(db.calls.len(), stopped_at + usize::from(step != "begin"));
    }
}

#[test]
fn observed_lease_loss_prevents_new_statements_and_rolls_back_an_open_transaction() {
    let operations = ["begin", "upsert", "satisfy", "notify"];
    for after in 0..=operations.len() {
        let active = Rc::new(Cell::new(after != 0));
        let mut db = Transaction {
            rows: vec![row()],
            expire_after: after
                .checked_sub(1)
                .map(|index| (operations[index], active.clone())),
            ..Default::default()
        };
        let error = ready(record_poll_checkpoint_ready(
            &mut db,
            REQUEST,
            || NOW,
            || active.get(),
        ))
        .unwrap_err();
        assert_eq!(error.cause, CheckpointReadyErrorCause::LeaseLost);
        assert_eq!(error.rollback_failure, None);
        let mut expected = operations[..after].to_vec();
        if after != 0 {
            expected.push("rollback");
        }
        assert_eq!(db.calls, expected);
    }
}
