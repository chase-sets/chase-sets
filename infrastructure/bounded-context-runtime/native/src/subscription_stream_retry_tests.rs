use super::*;
use crate::{
    ApplicationEvent, ApplicationOperation, ApplicationReply, BlockedStreamRow,
    SubscriptionApplicationTransaction, SubscriptionHandlerProgress,
};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

const KEY: &str = "categories:catalog:v1";
const STREAM: &str = "catalog.item-7";

#[derive(Clone, Debug)]
struct Event {
    id: String,
    stream: &'static str,
    version: i64,
    position: i64,
    kind: &'static str,
}
impl SubscriptionEvent for Event {
    fn application_identity(&self) -> ApplicationEvent<'_> {
        ApplicationEvent {
            id: &self.id,
            stream_id: self.stream,
            stream_version: self.version,
            global_position: self.position,
            event_type: self.kind,
        }
    }
}
fn event(version: i64, position: i64, kind: &'static str) -> Event {
    Event {
        id: format!("evt-{version}"),
        stream: STREAM,
        version,
        position,
        kind,
    }
}

#[derive(Clone, Copy, Debug)]
enum Outcome {
    Apply,
    AlreadyApplied,
    Fail(&'static str),
    Incomplete,
}

#[derive(Default)]
struct Db<'a> {
    trace: Vec<String>,
    /// Replies to successive blocked-stream reads.
    blocked: Vec<Option<BlockedStreamRow>>,
    outcomes: HashMap<i64, Outcome>,
    open: bool,
    current: Option<i64>,
    lose_at: Option<(&'static str, &'a Cell<bool>)>,
    /// Event ids the ledger records as applied before the retry.
    ledger: Vec<&'static str>,
}

impl Db<'_> {
    fn step(&mut self, step: impl Into<String>) {
        let step = step.into();
        if let Some((at, active)) = self.lose_at
            && step == at
        {
            active.set(false);
        }
        self.trace.push(step);
    }
    fn outcome(&self) -> Outcome {
        self.outcomes[&self.current.expect("an event in flight")]
    }
}

impl SubscriptionApplicationTransaction<Event> for Db<'_> {
    type Error = &'static str;
    async fn begin(&mut self) -> Result<(), Self::Error> {
        assert!(!self.open);
        self.open = true;
        self.step("begin");
        Ok(())
    }
    async fn commit(&mut self) -> Result<(), Self::Error> {
        assert!(self.open);
        self.open = false;
        self.step("commit");
        Ok(())
    }
    async fn rollback(&mut self) -> Result<(), Self::Error> {
        self.open = false;
        self.step("rollback");
        Ok(())
    }
    async fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        assert!(self.open);
        Ok(match op {
            ApplicationOperation::Insert { key, event, .. } => {
                assert_eq!(key, KEY);
                self.current = Some(event.stream_version);
                self.step("insert");
                let applied = matches!(self.outcome(), Outcome::AlreadyApplied);
                ApplicationReply::Status((!applied).then(|| "started".into()))
            }
            ApplicationOperation::Lock { .. } => {
                self.step("lock");
                ApplicationReply::Status(Some("applied".into()))
            }
            ApplicationOperation::ClearCascade { .. } => {
                self.step("clear");
                ApplicationReply::Affected(0)
            }
            ApplicationOperation::Complete { completion, .. } => {
                self.step(format!("complete:{}", completion.status()));
                ApplicationReply::Affected(1)
            }
            ApplicationOperation::Reclaim { .. } => panic!("unexpected reclaim"),
        })
    }
    async fn apply(&mut self, e: &Event) -> Result<SubscriptionHandlerProgress, Self::Error> {
        assert!(self.open);
        assert_eq!(self.current, Some(e.version));
        self.step(format!("apply {}", e.version));
        match self.outcome() {
            Outcome::Apply => Ok(SubscriptionHandlerProgress::Complete {
                output_global_positions: None,
            }),
            Outcome::Incomplete => {
                Ok(SubscriptionHandlerProgress::CascadeIncomplete { refreshed: 3 })
            }
            Outcome::Fail(error) => Err(error),
            Outcome::AlreadyApplied => panic!("an applied event must not be applied again"),
        }
    }
}

impl SubscriptionStreamTarget<Event> for Db<'_> {
    async fn read_blocked_stream(
        &mut self,
        statement: &'static str,
        key: &str,
        stream_id: &str,
    ) -> Result<Option<BlockedStreamRow>, Self::Error> {
        assert!(!self.open);
        assert_eq!(statement, SELECT_BLOCKED);
        assert_eq!((key, stream_id), (KEY, STREAM));
        self.step("read-blocked");
        Ok(self.blocked.remove(0))
    }
    async fn record_deferred(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        panic!("a retry never defers")
    }
}

impl SubscriptionPoisonTarget<Event> for Db<'_> {
    async fn upsert_poison_event(
        &mut self,
        _: &'static str,
        poison: SubscriptionPoison<'_>,
        event: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        assert!(!self.open);
        assert_eq!(
            (
                poison.projection_key,
                poison.projection_name,
                poison.target_context_name
            ),
            (KEY, "categories", "discovery")
        );
        assert_eq!(
            (poison.source_context_name, poison.subscription_version),
            ("catalog", 1)
        );
        assert_eq!(poison.message, "category mutation rejected");
        self.step(format!("poison {}", event.stream_version));
        Ok(())
    }
    async fn upsert_poison_blocked_stream(
        &mut self,
        _: &'static str,
        key: &str,
        stream_id: &str,
        _: i64,
        version: i64,
    ) -> Result<(), Self::Error> {
        assert_eq!((key, stream_id), (KEY, STREAM));
        self.step(format!("poison-stream {version}"));
        Ok(())
    }
}

impl SubscriptionStreamRetryTarget<Event> for Db<'_> {
    async fn applied_events(
        &mut self,
        statement: &'static str,
        key: &str,
        event_ids: &[&str],
    ) -> Result<Vec<String>, Self::Error> {
        assert!(!self.open);
        assert_eq!((statement, key), (SELECT_APPLIED, KEY));
        assert!(!event_ids.is_empty());
        self.step("read-applied");
        Ok(event_ids
            .iter()
            .filter(|id| self.ledger.contains(id))
            .map(|id| (*id).to_owned())
            .collect())
    }
    async fn write_stream_state(
        &mut self,
        statements: [&'static str; 2],
        key: &str,
        stream_id: &str,
    ) -> Result<(), Self::Error> {
        assert!(!self.open);
        assert_eq!((key, stream_id), (KEY, STREAM));
        let name = if statements == MARK_RETRYING {
            "retrying"
        } else if statements == MARK_BLOCKED {
            "blocked"
        } else if statements == RESOLVE {
            "resolve"
        } else {
            panic!("unknown stream state statements")
        };
        self.step(name);
        Ok(())
    }
}

fn row(first_version: i64, last_seen: i64) -> BlockedStreamRow {
    BlockedStreamRow {
        projection_key: KEY.into(),
        stream_id: STREAM.into(),
        first_blocked_global_position: 10,
        first_blocked_stream_version: first_version,
        last_seen_global_position: last_seen,
        deferred_event_count: 2,
        state: "blocked".into(),
    }
}

struct Run<'e> {
    events: &'e [Event],
    /// Serve these events for every read, ignoring the requested version.
    raw: bool,
    batch: u16,
    /// How many deadline checks pass.
    deadline: usize,
}
impl Default for Run<'_> {
    fn default() -> Self {
        Self {
            events: &[],
            raw: false,
            batch: 100,
            deadline: usize::MAX,
        }
    }
}

/// The retry's result and the (from version, limit) of each stream read.
type Retry = (
    Result<BlockedStreamRetried, RetryBlockedStreamError<&'static str>>,
    Vec<(i64, i64)>,
);

fn retry(db: &mut Db<'_>, run: Run<'_>) -> Retry {
    let active = db.lose_at.map(|(_, active)| active);
    let reads = RefCell::new(Vec::new());
    let checks = Cell::new(0usize);
    let result = {
        let future = retry_blocked_stream(
            db,
            BlockedStreamRetry {
                projection_key: KEY,
                projection_name: "categories",
                source_context_name: "catalog",
                target_context_name: "discovery",
                subscription_version: 1,
                lease: ApplicationLease {
                    owner_id: "native-category-1",
                    fencing_token: 9,
                },
                batch: NonZeroU16::new(run.batch).unwrap(),
            },
            STREAM,
            || active.is_none_or(Cell::get),
            async |from, limit| {
                reads.borrow_mut().push((from, limit));
                Ok(run
                    .events
                    .iter()
                    .filter(|e| run.raw || e.version >= from)
                    .take(usize::try_from(limit).unwrap())
                    .cloned()
                    .collect())
            },
            |e: &Event| e.kind != "Ignored",
            |error: &&'static str| SubscriptionHandlerFailure {
                kind: match *error {
                    "poison" => SubscriptionHandlerFailureKind::Permanent,
                    "budget" => SubscriptionHandlerFailureKind::TransactionBudgetExceeded,
                    "late" => SubscriptionHandlerFailureKind::OutOfTime,
                    _ => SubscriptionHandlerFailureKind::Transient,
                },
                message: "category mutation rejected",
                stack: None,
            },
            || {
                checks.set(checks.get() + 1);
                checks.get() <= run.deadline
            },
        );
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("recording executor yielded");
        };
        result
    };
    assert!(!db.open);
    (result, reads.into_inner())
}

fn retried(state: BlockedStreamRetryState, inspected: u64, applied: u64) -> BlockedStreamRetried {
    BlockedStreamRetried {
        state,
        inspected,
        applied,
    }
}
use BlockedStreamRetryState::{AlreadyResolved, Resolved, StillBlocked as Blocked};

#[test]
fn an_unblocked_stream_is_already_resolved_without_any_write() {
    let mut db = Db {
        blocked: vec![None],
        ..Default::default()
    };
    let (result, reads) = retry(&mut db, Run::default());
    assert_eq!(result, Ok(retried(AlreadyResolved, 0, 0)));
    assert_eq!(db.trace, ["read-blocked"]);
    assert!(reads.is_empty());
}

#[test]
fn reapplies_the_stream_in_version_batches_and_resolves_it() {
    let events = [
        event(3, 10, "Changed"),
        event(4, 11, "Ignored"),
        event(5, 12, "Changed"),
    ];
    let mut db = Db {
        blocked: vec![Some(row(3, 12)), Some(row(3, 12))],
        outcomes: HashMap::from([(3, Outcome::Apply), (5, Outcome::AlreadyApplied)]),
        ..Default::default()
    };
    let (result, reads) = retry(
        &mut db,
        Run {
            events: &events,
            batch: 2,
            ..Default::default()
        },
    );
    assert_eq!(result, Ok(retried(Resolved, 3, 2)));
    assert_eq!(reads, [(3, 2), (5, 2)]);
    assert_eq!(
        db.trace,
        [
            "read-blocked",
            "retrying",
            "read-applied",
            "begin",
            "insert",
            "apply 3",
            "clear",
            "complete:applied",
            "commit",
            "read-applied",
            "begin",
            "insert",
            "lock",
            "commit",
            "read-blocked",
            "resolve",
        ]
    );
}

#[test]
fn events_deferred_past_the_inspected_tail_keep_the_stream_blocked() {
    let events = [event(3, 10, "Changed")];
    for current in [Some(row(3, 15)), None] {
        let resolves = current.is_none();
        let mut db = Db {
            blocked: vec![Some(row(3, 10)), current],
            outcomes: HashMap::from([(3, Outcome::Apply)]),
            ..Default::default()
        };
        let (result, _) = retry(
            &mut db,
            Run {
                events: &events,
                ..Default::default()
            },
        );
        let state = if resolves {
            Resolved
        } else {
            Blocked(StillBlocked::Deferred)
        };
        assert_eq!(result, Ok(retried(state, 1, 1)));
        assert_eq!(
            db.trace.last().unwrap(),
            if resolves { "resolve" } else { "blocked" }
        );
    }
}

#[test]
fn a_transient_or_budget_failure_records_its_receipt_and_blocks_the_stream_again() {
    let events = [event(3, 10, "Changed"), event(4, 11, "Changed")];
    for error in ["timeout", "budget"] {
        let mut db = Db {
            blocked: vec![Some(row(3, 11))],
            outcomes: HashMap::from([(3, Outcome::Fail(error)), (4, Outcome::Apply)]),
            ..Default::default()
        };
        let (result, _) = retry(
            &mut db,
            Run {
                events: &events,
                ..Default::default()
            },
        );
        assert_eq!(result, Ok(retried(Blocked(StillBlocked::Transient), 1, 0)));
        assert_eq!(
            db.trace,
            [
                "read-blocked",
                "retrying",
                "read-applied",
                "begin",
                "insert",
                "apply 3",
                "rollback",
                "begin",
                "insert",
                "complete:transient",
                "commit",
                "blocked",
            ]
        );
    }
}

#[test]
fn a_permanent_failure_quarantines_the_event_which_blocks_the_stream() {
    let events = [event(3, 10, "Changed"), event(4, 11, "Changed")];
    let mut db = Db {
        blocked: vec![Some(row(3, 11))],
        outcomes: HashMap::from([(3, Outcome::Apply), (4, Outcome::Fail("poison"))]),
        ..Default::default()
    };
    let (result, _) = retry(
        &mut db,
        Run {
            events: &events,
            ..Default::default()
        },
    );
    assert_eq!(result, Ok(retried(Blocked(StillBlocked::Poison), 2, 1)));
    assert_eq!(
        db.trace[9..],
        [
            "begin",
            "insert",
            "apply 4",
            "rollback",
            "begin",
            "insert",
            "complete:poison",
            "commit",
            "poison 4",
            "poison-stream 4",
        ]
    );
}

#[test]
fn an_incomplete_cascade_or_the_deadline_stops_with_the_stream_blocked() {
    let events = [event(3, 10, "Changed"), event(4, 11, "Changed")];
    let mut db = Db {
        blocked: vec![Some(row(3, 11))],
        outcomes: HashMap::from([(3, Outcome::Incomplete)]),
        ..Default::default()
    };
    let (result, _) = retry(
        &mut db,
        Run {
            events: &events,
            ..Default::default()
        },
    );
    assert_eq!(
        result,
        Ok(retried(Blocked(StillBlocked::CascadeIncomplete), 1, 0))
    );
    assert_eq!(
        db.trace[2..],
        [
            "read-applied",
            "begin",
            "insert",
            "apply 3",
            "commit",
            "blocked"
        ]
    );

    // The first event is always attempted; the deadline is checked before the next.
    let mut db = Db {
        blocked: vec![Some(row(3, 11))],
        outcomes: HashMap::from([(3, Outcome::Apply), (4, Outcome::Apply)]),
        ..Default::default()
    };
    let (result, _) = retry(
        &mut db,
        Run {
            events: &events,
            deadline: 0,
            ..Default::default()
        },
    );
    assert_eq!(result, Ok(retried(Blocked(StillBlocked::Deadline), 1, 1)));
    assert_eq!(db.trace.last().unwrap(), "blocked");
    assert!(!db.trace.contains(&"apply 4".to_owned()));
}

#[test]
fn an_event_out_of_time_is_not_recorded_and_blocks_the_stream_again() {
    let events = [event(3, 10, "Changed"), event(4, 11, "Changed")];
    let late = Outcome::Fail("late");
    for (outcomes, state, applied, last) in [
        (vec![(3, late)], StillBlocked::Transient, 0, "apply 3"),
        (
            vec![(3, Outcome::Apply), (4, late)],
            StillBlocked::Deadline,
            1,
            "apply 4",
        ),
    ] {
        let mut db = Db {
            blocked: vec![Some(row(3, 11))],
            outcomes: HashMap::from_iter(outcomes),
            ..Default::default()
        };
        let run = Run {
            events: &events,
            ..Default::default()
        };
        let (result, _) = retry(&mut db, run);
        assert_eq!(result, Ok(retried(Blocked(state), applied + 1, applied)));
        assert_eq!(
            db.trace[db.trace.len() - 3..],
            [last, "rollback", "blocked"]
        );
    }
}

#[test]
fn skips_events_the_ledger_records_as_applied_before_the_deadline_counts() {
    let events = [
        event(3, 10, "Changed"),
        event(4, 11, "Changed"),
        event(5, 12, "Changed"),
        event(6, 13, "Changed"),
    ];
    // Applied events cost no transaction and no deadline: the retry still
    // attempts the first event the stream needs, then stops at the deadline.
    let mut db = Db {
        blocked: vec![Some(row(3, 13))],
        outcomes: HashMap::from([(5, Outcome::Apply)]),
        ledger: vec!["evt-3", "evt-4"],
        ..Default::default()
    };
    let (result, _) = retry(
        &mut db,
        Run {
            events: &events,
            deadline: 0,
            ..Default::default()
        },
    );
    assert_eq!(result, Ok(retried(Blocked(StillBlocked::Deadline), 3, 3)));
    assert_eq!(
        db.trace,
        [
            "read-blocked",
            "retrying",
            "read-applied",
            "begin",
            "insert",
            "apply 5",
            "clear",
            "complete:applied",
            "commit",
            "blocked",
        ]
    );
    // With time left it resolves, counting the skipped events as applied.
    let mut db = Db {
        blocked: vec![Some(row(3, 13)), Some(row(3, 13))],
        outcomes: HashMap::from([(5, Outcome::Apply), (6, Outcome::Apply)]),
        ledger: vec!["evt-3", "evt-4"],
        ..Default::default()
    };
    let (result, _) = retry(
        &mut db,
        Run {
            events: &events,
            ..Default::default()
        },
    );
    assert_eq!(result, Ok(retried(Resolved, 4, 4)));
    assert_eq!(db.trace.iter().filter(|s| *s == "begin").count(), 2);
}

#[test]
fn refuses_a_foreign_row_events_outside_the_request_and_a_lost_lease() {
    let mut foreign = row(3, 11);
    foreign.stream_id = "catalog.item-8".into();
    let mut db = Db {
        blocked: vec![Some(foreign)],
        ..Default::default()
    };
    let (result, _) = retry(&mut db, Run::default());
    assert_eq!(result, Err(RetryBlockedStreamError::InvalidBlockedStream));
    assert_eq!(db.trace, ["read-blocked"]);

    let mut other = event(3, 10, "Changed");
    other.stream = "catalog.item-8";
    for events in [vec![event(2, 9, "Changed")], vec![other]] {
        let mut db = Db {
            blocked: vec![Some(row(3, 11))],
            ..Default::default()
        };
        let (result, _) = retry(
            &mut db,
            Run {
                events: &events,
                raw: true,
                ..Default::default()
            },
        );
        assert_eq!(result, Err(RetryBlockedStreamError::InvalidEvent));
        assert_eq!(db.trace, ["read-blocked", "retrying"]);
    }

    for at in ["read-blocked", "retrying"] {
        let active = Cell::new(true);
        let mut db = Db {
            blocked: vec![Some(row(3, 11))],
            lose_at: Some((at, &active)),
            ..Default::default()
        };
        let (result, _) = retry(&mut db, Run::default());
        assert_eq!(result, Err(RetryBlockedStreamError::LeaseLost));
        assert_eq!(db.trace.last().unwrap(), at);
    }
}
