use super::*;
use crate::*;
use std::{
    collections::VecDeque,
    pin::pin,
    task::{Context, Poll, Waker},
};

#[path = "subscription_outputs_tests.rs"]
mod outputs;

struct Row {
    id: String,
    position: i64,
    stream: &'static str,
}
impl SubscriptionEvent for Row {
    fn application_identity(&self) -> ApplicationEvent<'_> {
        ApplicationEvent {
            id: &self.id,
            global_position: self.position,
            stream_id: self.stream,
            stream_version: self.position,
            event_type: "Assigned",
        }
    }
}
fn rows(start: i64, streams: &[&'static str]) -> Vec<Row> {
    streams
        .iter()
        .enumerate()
        .map(|(i, stream)| {
            let position = start + i as i64;
            Row {
                id: position.to_string(),
                position,
                stream,
            }
        })
        .collect()
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Store {
    writes: Vec<i64>,
    applied: HashSet<String>,
    deferred: Vec<i64>,
}
#[derive(Default)]
struct Target {
    store: Store,
    tx: Option<Store>,
    blocked: HashSet<String>,
    log: Vec<String>,
    cursors: Vec<i64>,
    page_error: Option<&'static str>,
    individual_error: Option<&'static str>,
    incomplete: Option<i64>,
    ambiguous: bool,
    rollback_fails: bool,
    /// How many more events may start in a page, and alone. None: any number.
    page_starts: Option<usize>,
    alone_starts: Option<usize>,
    /// The event whose handler leaves its work to the next one, and whether it has.
    leaves: Option<i64>,
    across: bool,
    leaving: bool,
    owes: bool,
    /// Set for `apply_to_outputs`: the events whose handler appends something.
    outputs: Option<Vec<i64>>,
    /// The next failures of a handler, in order: each once, at its event.
    fails: VecDeque<(i64, &'static str)>,
    /// Where a write that was left to go out with others fails: at this event's handler, or
    /// at the first mark that an event is applied. And whether it has.
    late_write: Option<Option<i64>>,
    parts: bool,
    /// How many of the claims to be taken back are not found.
    unclaim_misses: u64,
    /// How many more times the lease is found held. None: always.
    lease: Option<usize>,
    /// How many of the ledger's operations went out at once, each time that there were any.
    together: Vec<usize>,
}
impl Target {
    fn fails(&mut self, row: &Row) -> Result<(), &'static str> {
        match self.fails.pop_front_if(|(at, _)| *at == row.position) {
            Some((_, error)) => Err(error),
            None => Ok(()),
        }
    }
    fn late_write_fails(&mut self, at: Option<i64>) -> bool {
        let fails = self.late_write.take_if(|late| *late == at).is_some();
        self.parts |= fails;
        fails
    }
    fn log(&mut self, msg: impl Into<String>) {
        self.log.push(msg.into());
    }
    fn project(&mut self, row: &Row) -> SubscriptionHandlerProgress {
        self.tx.as_mut().unwrap().writes.push(row.position);
        if self.incomplete == Some(row.position) {
            return SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 4 };
        }
        let appended = self.outputs.as_ref().map(|outputs| {
            let appends = outputs.contains(&row.position);
            Vec::from_iter(appends.then_some(1000 + row.position))
        });
        SubscriptionHandlerProgress::Complete {
            output_global_positions: appended,
        }
    }
}
impl SubscriptionApplicationTransaction<Row> for Target {
    type Error = &'static str;
    async fn begin(&mut self) -> Result<(), Self::Error> {
        self.log("begin");
        (self.leaving, self.owes) = (false, false);
        assert!(self.tx.replace(self.store.clone()).is_none());
        Ok(())
    }
    async fn commit(&mut self) -> Result<(), Self::Error> {
        self.log("commit");
        self.store = self.tx.take().unwrap();
        if self.ambiguous {
            Err("lost commit reply")
        } else {
            Ok(())
        }
    }
    async fn rollback(&mut self) -> Result<(), Self::Error> {
        self.log("rollback");
        if self.rollback_fails {
            return Err("lost rollback reply");
        }
        self.tx.take();
        Ok(())
    }
    async fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        assert!(self.tx.is_some());
        match op {
            ApplicationOperation::Insert { event, .. } => {
                self.log(format!("claim {}", event.id));
                let new = !self.tx.as_ref().unwrap().applied.contains(event.id);
                Ok(ApplicationReply::Status(new.then(|| "started".into())))
            }
            ApplicationOperation::Lock { event_id, .. } => {
                self.log(format!("lock {event_id}"));
                Ok(ApplicationReply::Status(Some("applied".into())))
            }
            ApplicationOperation::Complete {
                event_id,
                completion,
                ..
            } => {
                if self.late_write_fails(None) {
                    return Err("late write");
                }
                self.log(format!("{} {event_id}", completion.status()));
                if completion.status() == "applied" {
                    self.tx.as_mut().unwrap().applied.insert(event_id.into());
                }
                Ok(ApplicationReply::Affected(1))
            }
            ApplicationOperation::ClearCascade { event_id, .. } => {
                self.log(format!("clear {event_id}"));
                Ok(ApplicationReply::Affected(0))
            }
            ApplicationOperation::Reclaim { .. } => unreachable!(),
        }
    }
    async fn ledger_all(
        &mut self,
        ops: &[ApplicationOperation<'_>],
    ) -> Result<Vec<ApplicationReply>, Self::Error> {
        self.together.extend((!ops.is_empty()).then_some(ops.len()));
        let mut replies = Vec::new();
        for op in ops {
            replies.push(self.ledger(*op).await?);
        }
        Ok(replies)
    }
    async fn apply(&mut self, row: &Row) -> Result<SubscriptionHandlerProgress, Self::Error> {
        self.log(format!("individual {}", row.id));
        self.fails(row)?;
        if row.position == 2
            && let Some(e) = self.individual_error
        {
            return Err(e);
        }
        Ok(self.project(row))
    }
}
impl SubscriptionStreamTarget<Row> for Target {
    async fn read_blocked_stream(
        &mut self,
        _: &'static str,
        key: &str,
        stream: &str,
    ) -> Result<Option<BlockedStreamRow>, Self::Error> {
        assert!(self.tx.is_none());
        Ok(self.blocked.contains(stream).then(|| BlockedStreamRow {
            projection_key: key.into(),
            stream_id: stream.into(),
            first_blocked_global_position: 1,
            first_blocked_stream_version: 1,
            last_seen_global_position: 1,
            deferred_event_count: 0,
            state: "blocked".into(),
        }))
    }
    async fn record_deferred(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        pos: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        assert!(self.tx.is_none());
        self.log(format!("defer {pos}"));
        self.store.deferred.push(pos);
        Ok(())
    }
}
impl SubscriptionBatchTarget<Row> for Target {
    async fn blocked_streams(
        &mut self,
        statement: &'static str,
        _: &str,
        streams: &[&str],
    ) -> Result<HashSet<String>, Self::Error> {
        assert_eq!(statement, SELECT_BLOCKED_STREAMS);
        let unique: HashSet<_> = streams.iter().collect();
        assert_eq!(unique.len(), streams.len(), "stream IDs are deduplicated");
        self.log("blocked?");
        Ok(streams
            .iter()
            .filter(|s| self.blocked.contains(**s))
            .map(|s| s.to_string())
            .collect())
    }
    async fn unclaim(
        &mut self,
        statement: &'static str,
        _: &str,
        events: &[&str],
        fencing_token: i64,
    ) -> Result<u64, Self::Error> {
        assert_eq!((statement, fencing_token), (UNCLAIM, 1));
        assert!(self.tx.is_some());
        self.log(format!("unclaim {}", events.join(" ")));
        Ok(events.len() as u64 - self.unclaim_misses)
    }
    async fn defer(
        &mut self,
        statement: &'static str,
        _: &str,
        event: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        assert_eq!(statement, crate::subscription_stream::DEFER);
        self.log(format!("defer {}", event.id));
        self.tx
            .as_mut()
            .unwrap_or(&mut self.store)
            .deferred
            .push(event.global_position);
        Ok(())
    }
    fn leaves_across_streams(&self) -> bool {
        self.across
    }
    fn leave_to_next(&mut self, event: &Row, next: &Row) {
        assert!(self.across || event.stream == next.stream);
        self.leaving = self.leaves == Some(event.position);
    }
    fn owes_next(&self) -> bool {
        self.owes
    }
    fn must_part(&mut self) -> bool {
        std::mem::take(&mut self.parts)
    }
    async fn apply_in_page(
        &mut self,
        row: &Row,
        _: bool,
        _: bool,
    ) -> Result<(SubscriptionHandlerProgress, bool), Self::Error> {
        self.owes = std::mem::take(&mut self.leaving);
        if self.owes {
            self.log(format!("leave {}", row.id));
            return Ok((
                SubscriptionHandlerProgress::Complete {
                    output_global_positions: None,
                },
                false,
            ));
        }
        self.log(format!("page {}", row.id));
        if self.late_write_fails(Some(row.position)) {
            return Err("bad");
        }
        self.fails(row)?;
        if row.position == 2
            && let Some(e) = self.page_error
        {
            return Err(e);
        }
        Ok((self.project(row), false))
    }
}
impl SubscriptionPoisonTarget<Row> for Target {
    async fn upsert_poison_event(
        &mut self,
        _: &'static str,
        _: SubscriptionPoison<'_>,
        event: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        assert!(self.tx.is_none());
        self.log(format!("quarantine {}", event.id));
        Ok(())
    }
    async fn upsert_poison_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        stream: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        self.log(format!("block {stream}"));
        self.blocked.insert(stream.into());
        Ok(())
    }
}
impl SubscriptionPageTarget<Row> for Target {
    async fn write_checkpoint(&mut self, op: CheckpointOperation<'_>) -> Result<u64, Self::Error> {
        assert!(self.tx.is_none(), "cursor used the projection transaction");
        if let CheckpointOperation::Save(bind) = op {
            self.log(format!("checkpoint {}", bind.global_position));
            self.cursors.push(bind.global_position);
        }
        Ok(1)
    }
    async fn read_application_age_ms(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<f64>, Self::Error> {
        unreachable!()
    }
    fn may_start(&mut self, shared_page: bool) -> bool {
        assert_eq!(self.tx.is_some(), shared_page);
        let left = if shared_page {
            &mut self.page_starts
        } else {
            &mut self.alone_starts
        };
        match left {
            None => true,
            Some(0) => false,
            Some(left) => {
                *left -= 1;
                true
            }
        }
    }
}
async fn run(
    db: &mut Target,
    start: i64,
    events: Vec<Row>,
    head: i64,
) -> Result<AppliedSubscriptionPage, ApplySubscriptionPageError<&'static str>> {
    let page = prepare_subscription_replay(
        "items:catalog:v3",
        || true,
        async |_, _| {
            Ok::<_, ()>(Some(CheckpointRecoveryRow {
                last_global_position: start,
                recovery_global_position: Some(start),
            }))
        },
        async |_, _, _| Ok(Some(head.to_string())),
    )
    .await
    .unwrap()
    .read_page(
        SubscriptionPageSelection {
            event_types: &["Assigned"],
            stream_prefixes: &[],
            limit: 100,
        },
        || true,
        async |_, _, _| Ok::<_, ()>(Some(head.to_string())),
        async |_| Ok(events),
    )
    .await
    .unwrap();
    let to_outputs = db.outputs.is_some();
    let settings = ApplySubscriptionPageSettings {
        lease: SubscriptionCheckpointLease {
            projection: "items",
            source_context: "catalog",
            subscription_version: 3,
            owner: "worker",
            fencing_token: 1,
        },
        policy: SubscriptionErrorPolicy::StrictPerStream,
        checkpoint_stride: if to_outputs { 1 } else { 100 }.try_into().unwrap(),
        settle_idle_checkpoints: true,
        target_context: "discovery",
        batch_bounded_cascades: false,
        budget_escalation_ms: 1000.try_into().unwrap(),
    };
    let clock = &mut IdleCheckpointClock::default();
    let mut lease = db.lease;
    let active = || match &mut lease {
        None => true,
        Some(0) => false,
        Some(left) => {
            *left -= 1;
            true
        }
    };
    let matches = |r: &Row| r.stream != "unmatched";
    if to_outputs {
        page.apply_to_outputs(db, settings, clock, || 0, active, matches, classify)
            .await
    } else {
        page.apply_batched(db, settings, clock, || 0, active, matches, classify)
            .await
    }
}
fn classify<'e>(e: &'e &'static str) -> SubscriptionHandlerFailure<'e> {
    SubscriptionHandlerFailure {
        kind: match *e {
            "bad" => SubscriptionHandlerFailureKind::Permanent,
            "late" => SubscriptionHandlerFailureKind::OutOfTime,
            "wait" => SubscriptionHandlerFailureKind::Waiting,
            _ => SubscriptionHandlerFailureKind::Transient,
        },
        message: e,
        stack: None,
    }
}
fn ready<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(v) => v,
        Poll::Pending => panic!("fake port unexpectedly pending"),
    }
}

#[test]
fn defers_or_claims_and_applies_in_order_and_completes_before_a_separate_cursor() {
    let mut db = Target::default();
    db.blocked.insert("blocked".into());
    db.store.applied.insert("3".into());
    let result = ready(run(
        &mut db,
        0,
        rows(1, &["ok", "blocked", "ok", "unmatched", "ok"]),
        5,
    ))
    .unwrap();
    assert_eq!(
        db.log,
        [
            "begin",
            "blocked?",
            "claim 1",
            "claim 3",
            "claim 5",
            "page 1",
            "defer 2",
            "lock 3",
            "page 5",
            "applied 1",
            "applied 5",
            "commit",
            "checkpoint 5"
        ]
    );
    assert_eq!(
        (result.processed, db.store.writes, db.store.deferred),
        (5, vec![1, 5], vec![2])
    );
}

#[test]
fn the_last_two_operations_of_an_event_that_runs_alone_go_out_together() {
    // A page of one, one of a reaction's, and two events whose page failed.
    let steps = ["clear 1", "applied 1", "commit", "checkpoint 1"];
    for (outputs, claims) in [(None, vec![1]), (Some(vec![1]), vec![])] {
        let mut db = Target {
            outputs,
            ..Target::default()
        };
        let result = ready(run(&mut db, 0, rows(1, &["ok"]), 1));
        assert_eq!(result.unwrap().processed, 1);
        assert_eq!(db.together, [claims, vec![2]].concat());
        assert_eq!(db.log[db.log.len() - 4..], steps);
    }
    let mut db = Target {
        fails: VecDeque::from([(2, "again")]),
        ..Target::default()
    };
    let result = ready(run(&mut db, 0, rows(1, &["a", "b"]), 2));
    assert_eq!(result.unwrap().processed, 2);
    assert_eq!(db.together, [2, 2, 2]);

    // When the mark is refused, nothing of the event stands.
    let mut db = Target {
        late_write: Some(None),
        outputs: Some(vec![]),
        ..Target::default()
    };
    db.parts = false;
    let result = ready(run(&mut db, 0, rows(1, &["ok"]), 1));
    assert_eq!(
        db.log[..5],
        ["begin", "blocked?", "claim 1", "page 1", "clear 1"]
    );
    assert_eq!(db.log[5], "rollback");
    assert_eq!((result.unwrap().processed, db.store.writes), (1, vec![1]));
}

#[test]
fn transient_page_error_rolls_back_every_effect_before_fresh_individual_transactions() {
    let mut db = Target {
        page_error: Some("budget"),
        ..Target::default()
    };
    db.blocked.insert("blocked".into());
    let result = ready(run(&mut db, 0, rows(1, &["a", "b", "blocked"]), 3)).unwrap();
    assert_eq!(
        db.log,
        [
            "begin",
            "blocked?",
            "claim 1",
            "claim 2",
            "page 1",
            "page 2",
            "rollback",
            "begin",
            "claim 1",
            "individual 1",
            "clear 1",
            "applied 1",
            "commit",
            "begin",
            "claim 2",
            "individual 2",
            "clear 2",
            "applied 2",
            "commit",
            "defer 3",
            "checkpoint 3"
        ]
    );
    assert_eq!(
        (db.store.writes, db.store.deferred, result.processed),
        (vec![1, 2], vec![3], 3)
    );
}

#[test]
fn permanent_error_is_not_reexecuted_and_quarantines_before_later_stream_facts() {
    let mut db = Target {
        page_error: Some("bad"),
        ..Target::default()
    };
    let result = ready(run(&mut db, 0, rows(1, &["a", "b", "b", "c"]), 4)).unwrap();
    assert_eq!(
        db.log,
        [
            "begin",
            "blocked?",
            "claim 1",
            "claim 2",
            "claim 3",
            "claim 4",
            "page 1",
            "page 2",
            "rollback",
            "begin",
            "claim 1",
            "individual 1",
            "clear 1",
            "applied 1",
            "commit",
            "blocked?",
            "begin",
            "claim 2",
            "poison 2",
            "commit",
            "quarantine 2",
            "block b",
            "defer 3",
            "begin",
            "claim 4",
            "individual 4",
            "clear 4",
            "applied 4",
            "commit",
            "checkpoint 4"
        ]
    );
    assert_eq!(
        (db.store.writes, db.store.deferred, result.processed),
        (vec![1, 4], vec![3], 4)
    );
}

#[test]
fn a_write_that_fails_later_than_its_event_is_that_events_own_failure() {
    // What the handler makes of it says nothing about the event it was found at.
    for late_write in [Some(3), None] {
        let mut db = Target {
            late_write: Some(late_write),
            individual_error: Some("bad"),
            ..Target::default()
        };
        let result = ready(run(&mut db, 0, rows(1, &["a", "b", "c", "b"]), 4)).unwrap();
        let again = db.log.iter().position(|line| line == "rollback").unwrap();
        let alone =
            |line: &&String| line.starts_with("individual") || line.starts_with("quarantine");
        let alone: Vec<_> = db.log[again..].iter().filter(alone).collect();
        assert_eq!(
            alone,
            [
                "individual 1",
                "individual 2",
                "quarantine 2",
                "individual 3"
            ],
            "{late_write:?}"
        );
        assert_eq!(
            (db.store.writes, db.store.deferred, result.processed),
            (vec![1, 3], vec![4], 4)
        );
    }
}

#[test]
fn unresolved_individual_failure_can_checkpoint_only_the_prior_event() {
    let mut db = Target {
        page_error: Some("budget"),
        individual_error: Some("retry"),
        ..Target::default()
    };
    assert!(matches!(
        ready(run(&mut db, 0, rows(1, &["a", "b", "c"]), 8)),
        Err(ApplySubscriptionPageError::Event(_))
    ));
    assert_eq!(db.store.writes, [1]);
    assert_eq!(db.cursors, [1]);
    assert!(db.log.iter().any(|s| s == "transient 2"));
}

#[test]
fn ambiguous_commit_and_unconfirmed_rollback_neither_count_nor_retry() {
    let mut db = Target {
        ambiguous: true,
        ..Target::default()
    };
    assert_eq!(
        ready(run(&mut db, 0, rows(1, &["a", "b"]), 2)),
        Err(ApplySubscriptionPageError::PageTransaction(
            PageTransactionError::CommitUnconfirmed("lost commit reply")
        ))
    );
    assert_eq!(db.store.writes, [1, 2]);
    assert!(db.cursors.is_empty());
    assert_eq!(db.log.iter().filter(|s| *s == "begin").count(), 1);
    let mut db = Target {
        page_error: Some("bad"),
        rollback_fails: true,
        ..Target::default()
    };
    assert!(matches!(
        ready(run(&mut db, 0, rows(1, &["a", "b"]), 2)),
        Err(ApplySubscriptionPageError::PageTransaction(
            PageTransactionError::Rollback { .. }
        ))
    ));
    assert!(db.cursors.is_empty());
    assert_eq!(db.log.last().unwrap(), "rollback");
}

#[test]
fn partial_cascade_pins_cursor_and_suppresses_idle_tail() {
    let mut db = Target {
        incomplete: Some(2),
        ..Target::default()
    };
    let r = ready(run(&mut db, 0, rows(1, &["a", "b"]), 8)).unwrap();
    assert!(r.cascade_in_progress);
    assert_eq!((r.processed, r.last_checkpointed_global_position), (5, 1));
    assert_eq!(db.store.writes, [1, 2]);
    assert_eq!(db.cursors, [1]);
    let r = ready(run(&mut db, 1, rows(2, &["b"]), 8)).unwrap();
    assert!(r.cascade_in_progress);
    assert_eq!((r.processed, r.last_checkpointed_global_position), (4, 1));
    assert_eq!(db.cursors, [1]);
}

#[test]
fn a_page_out_of_time_keeps_what_it_did_and_leaves_the_rest_untouched() {
    let page = || rows(1, &["ok", "blocked", "unmatched", "ok", "ok"]);
    let mut db = Target {
        page_starts: Some(1),
        ..Target::default()
    };
    db.blocked.insert("blocked".into());
    // The source is far ahead, and the checkpoint must not settle there.
    let r = ready(run(&mut db, 0, page(), 90)).unwrap();
    assert_eq!(
        db.log,
        [
            "begin",
            "blocked?",
            "claim 1",
            "claim 4",
            "claim 5",
            "page 1",
            "defer 2",
            "unclaim 4 5",
            "applied 1",
            "commit",
            "checkpoint 3"
        ]
    );
    assert_eq!(
        (r.processed, r.last_global_position, r.cascade_in_progress),
        (3, 3, false)
    );
    // The next pass starts at the event the page did not reach.
    db.page_starts = None;
    let r = ready(run(&mut db, 3, rows(4, &["ok", "ok"]), 90)).unwrap();
    assert_eq!((r.processed, r.last_global_position), (2, 90));
    assert_eq!(db.store.writes, [1, 4, 5]);
    assert_eq!(db.store.deferred, [2]);
    // Only what this page inserted is taken back, and all of it or nothing is stored.
    for misses in [0, 1] {
        let mut db = Target {
            page_starts: Some(0),
            unclaim_misses: misses,
            ..Target::default()
        };
        db.store.applied.insert("2".into());
        let r = ready(run(&mut db, 0, rows(1, &["ok", "ok", "ok"]), 90));
        assert!(db.log.iter().any(|s| s == "unclaim 3"));
        assert_eq!(r.is_ok(), misses == 0);
        assert_eq!(db.store.writes, [1][misses as usize..]);
    }
}

#[test]
fn a_page_out_of_time_takes_back_no_claim_of_a_blocked_or_an_applied_event() {
    let mut db = Target {
        page_starts: Some(0),
        ..Target::default()
    };
    db.blocked.insert("blocked".into());
    db.store.applied.insert("4".into());
    let page = rows(1, &["ok", "ok", "blocked", "ok", "ok"]);
    let r = ready(run(&mut db, 0, page, 90)).unwrap();
    assert!(db.log.iter().any(|s| s == "unclaim 2 5"), "{:?}", db.log);
    assert_eq!((r.processed, r.last_global_position), (1, 1));
    assert_eq!(db.store.writes, [1]);
}

#[test]
fn an_event_out_of_the_pages_time_gets_the_rest_alone_and_no_failure_is_recorded() {
    let mut db = Target {
        page_error: Some("late"),
        ..Target::default()
    };
    let r = ready(run(&mut db, 0, rows(1, &["a", "b", "c"]), 3)).unwrap();
    assert_eq!(r.last_global_position, 3);
    assert_eq!(db.store.writes, [1, 2, 3]);
    assert_eq!(db.log.iter().filter(|s| *s == "rollback").count(), 1);
    assert!(no_failure(&db));
}

#[test]
fn out_of_time_alone_keeps_the_events_before_it_and_no_failure_is_recorded() {
    let late = || Target {
        page_error: Some("late"),
        individual_error: Some("late"),
        ..Target::default()
    };
    let mut db = late();
    let r = ready(run(&mut db, 0, rows(1, &["a", "b", "c"]), 90)).unwrap();
    assert_eq!((r.processed, r.last_global_position), (1, 1));
    assert_eq!(
        (db.cursors.clone(), db.store.writes.clone()),
        (vec![1], vec![1])
    );
    assert!(no_failure(&db));
    // Alone from the start, with nothing before it.
    for page in [&["b"][..], &["b", "c"]] {
        let mut db = late();
        assert_eq!(
            ready(run(&mut db, 1, rows(2, page), 90)),
            Err(ApplySubscriptionPageError::PageTransaction(
                PageTransactionError::Handler {
                    index: 0,
                    error: "late"
                }
            ))
        );
        assert_eq!(db.log.last().unwrap(), "rollback");
        assert_eq!(db.log.iter().filter(|s| *s == "begin").count(), 1);
        assert!(db.cursors.is_empty() && no_failure(&db));
    }
    // No time to start another once its page has rolled back.
    let mut db = Target {
        alone_starts: Some(0),
        ..late()
    };
    let r = ready(run(&mut db, 0, rows(1, &["a", "b"]), 90)).unwrap();
    assert_eq!((r.processed, r.last_global_position), (1, 1));
    assert!(!db.log.iter().any(|s| s == "individual 2"));
}

#[test]
fn an_event_leaves_its_work_only_to_its_streams_next_which_the_page_then_starts() {
    // No time to start another event, but the page cannot end between the two.
    let mut db = Target {
        leaves: Some(1),
        page_starts: Some(0),
        ..Target::default()
    };
    let r = ready(run(
        &mut db,
        0,
        rows(1, &["a", "unmatched", "a", "a", "b"]),
        90,
    ))
    .unwrap();
    assert_eq!(
        db.log,
        [
            "begin",
            "blocked?",
            "claim 1",
            "claim 3",
            "claim 4",
            "claim 5",
            "leave 1",
            "page 3",
            "unclaim 4 5",
            "applied 1",
            "applied 3",
            "commit",
            "checkpoint 3"
        ]
    );
    assert_eq!((r.processed, r.last_global_position), (3, 3));
    assert_eq!(db.store.writes, [3]);
    // Neither an event of another stream nor the end of the page is a next one.
    for streams in [&["a", "b", "a"][..], &["a", "unmatched"]] {
        let mut db = Target {
            leaves: Some(1),
            ..Target::default()
        };
        ready(run(&mut db, 0, rows(1, streams), 90)).unwrap();
        assert!(db.store.writes.starts_with(&[1]));
    }
}

#[test]
fn work_left_to_an_event_that_does_not_run_is_done_by_the_one_that_left_it() {
    let mut db = Target {
        leaves: Some(1),
        ..Target::default()
    };
    db.store.applied.insert("2".into());
    ready(run(&mut db, 0, rows(1, &["a", "a", "a"]), 3)).unwrap();
    assert_eq!(db.log.iter().filter(|s| *s == "rollback").count(), 1);
    assert!(db.log.iter().any(|s| s == "individual 1"));
    assert_eq!((db.store.writes, db.cursors), (vec![1, 3], vec![3]));
    // Nor does a rejection of the next one take the work along.
    let mut db = Target {
        leaves: Some(1),
        page_error: Some("bad"),
        ..Target::default()
    };
    ready(run(&mut db, 0, rows(1, &["a", "a", "a"]), 3)).unwrap();
    assert_eq!((db.store.writes, db.store.deferred), (vec![1], vec![3]));
    assert!(db.log.iter().any(|s| s == "quarantine 2"));
}

#[test]
fn an_event_may_leave_its_work_to_another_stream_that_the_page_applies() {
    let across = || Target {
        leaves: Some(1),
        across: true,
        page_starts: Some(0),
        ..Target::default()
    };
    let mut db = across();
    let r = ready(run(&mut db, 0, rows(1, &["a", "b", "a"]), 90)).unwrap();
    assert_eq!((r.processed, r.last_global_position), (2, 2));
    assert_eq!(db.store.writes, [2]);
    // An event of a blocked stream is put aside, so nothing is left to it.
    let mut db = across();
    db.blocked.insert("b".into());
    ready(run(&mut db, 0, rows(1, &["a", "b", "a"]), 90)).unwrap();
    assert!(!db.log.iter().any(|s| s.starts_with("leave ")));
    assert!(db.store.writes.starts_with(&[1]));
    // One that fails for itself, or was applied before, has each do its own.
    let mut db = Target {
        page_error: Some("bad"),
        ..across()
    };
    ready(run(&mut db, 0, rows(1, &["a", "b"]), 90)).unwrap();
    assert_eq!(db.store.writes, [1]);
    assert!(db.log.iter().any(|s| s == "quarantine 2"));
    let mut db = across();
    db.store.applied.insert("2".into());
    ready(run(&mut db, 0, rows(1, &["a", "b"]), 90)).unwrap();
    assert_eq!(db.store.writes, [1]);
}

fn no_failure(db: &Target) -> bool {
    let recorded = |s: &String| {
        ["transient", "poison", "quarantine", "block "]
            .iter()
            .any(|word| s.starts_with(word))
    };
    !db.log.iter().any(recorded)
}

#[test]
fn full_page_does_not_advance_over_event_101() {
    let mut db = Target::default();
    assert_eq!(
        ready(run(&mut db, 0, rows(1, &["a"; 101]), 101)),
        Err(ApplySubscriptionPageError::InvalidPage)
    );
    assert!(db.log.is_empty());
    let first = ready(run(&mut db, 0, rows(1, &["a"; 100]), 101)).unwrap();
    assert_eq!(
        (first.processed, first.last_checkpointed_global_position),
        (100, 100)
    );
    assert_eq!(db.store.writes, (1..=100).collect::<Vec<_>>());
    let second = ready(run(&mut db, 100, rows(101, &["a"]), 101)).unwrap();
    assert_eq!(second.processed, 1);
    assert_eq!(db.cursors, [100, 101]);
    assert_eq!(db.log.iter().filter(|s| *s == "begin").count(), 2);
}
