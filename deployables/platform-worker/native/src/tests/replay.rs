use std::cell::{Cell, RefCell};

use chase_sets_bounded_context_runtime::{
    ApplicationEvent, ApplicationOperation, ApplicationReply, ApplySubscriptionEventCause,
    ApplySubscriptionPageError, BlockedStreamRow, CheckpointOperation, CheckpointRecoveryRow,
    CheckpointWriteCause, IdleCheckpointError, IdleCheckpointResult, MatchedSubscriptionEventError,
    PrepareSubscriptionReplayError, SubscriptionApplicationTransaction,
    SubscriptionHandlerProgress, SubscriptionPageTarget, SubscriptionPoison,
    SubscriptionPoisonTarget, SubscriptionStreamTarget,
};
use chase_sets_event_core_postgres_read_model::{EventPageParam, EventPageStatement};
use chase_sets_identity_founders_cohort_worker::{
    CHECKPOINT_KEY, FounderClaimPgRow, OwnedFounderCohortEvent,
};
use chase_sets_platform_runtime::{
    CheckpointReadyBinding, CheckpointReadyErrorCause, CheckpointReadyRow,
    CheckpointReadyTransaction, WorkerLeaseRelease, WorkerLeaseStop,
};

use super::*;

const POSITION: i64 = 9_007_199_254_740_995;
const TOKEN: i64 = 9_007_199_254_740_993;

async fn ignore_status(_: &HeldWorkerLease, _: u64, _: LeasedRunnerStatus<'_>) -> bool {
    true
}

struct Recorder<'a> {
    calls: &'a RefCell<Vec<&'static str>>,
    monotonic_ms: &'a Cell<u64>,
    generation: Option<FounderReplayGeneration>,
    generation_during_write: Option<FounderReplayGeneration>,
    expire_on: Option<&'static str>,
    refuse_rollback: bool,
    transaction_open: bool,
    lock_held: bool,
    pending: Option<i64>,
    committed: Option<i64>,
}

impl Recorder<'_> {
    fn record(&self, step: &'static str) {
        self.calls.borrow_mut().push(step);
        if self.expire_on == Some(step) {
            self.monotonic_ms.set(30);
        }
    }

    fn start(&mut self, step: &'static str) {
        assert!(!self.transaction_open);
        assert!(!self.lock_held);
        self.transaction_open = true;
        self.record(step);
    }

    fn finish(&mut self, step: &'static str) {
        assert!(self.transaction_open);
        self.transaction_open = false;
        self.lock_held = false;
        self.record(step);
    }
}

impl FounderClaimTarget for Recorder<'_> {
    async fn read_checkpoint_recovery(
        &mut self,
        _: &'static str,
        key: &str,
    ) -> Result<Option<CheckpointRecoveryRow>, Self::Error> {
        assert_eq!(key, CHECKPOINT_KEY);
        self.record("recovery");
        Ok(None)
    }
}

impl FounderReplayTarget for Recorder<'_> {
    fn replay_target_drained(&self) -> bool {
        !self.transaction_open
    }

    async fn read_founder_generation(
        &mut self,
        sql: &'static str,
        bindings: [&'static str; 2],
    ) -> Result<Option<FounderReplayGeneration>, Self::Error> {
        assert_eq!(
            bindings,
            ["identity", "identity-founders-cohort-projection"]
        );
        if self.transaction_open {
            assert_eq!(
                sql.trim_end()
                    .strip_suffix("\nFOR SHARE OF generation, revision"),
                Some(READ_FOUNDER_GENERATION)
            );
            assert!(!self.lock_held);
            self.lock_held = true;
            self.record("generation-lock");
            Ok(self.generation_during_write.clone())
        } else {
            assert_eq!(sql, READ_FOUNDER_GENERATION);
            self.record("generation");
            Ok(self.generation.clone())
        }
    }
}

impl SubscriptionPageTarget<OwnedFounderCohortEvent> for Recorder<'_> {
    async fn write_checkpoint(
        &mut self,
        operation: CheckpointOperation<'_>,
    ) -> Result<u64, Self::Error> {
        match operation {
            CheckpointOperation::Begin => self.start("begin"),
            CheckpointOperation::Lock(key) => {
                assert_eq!(key, CHECKPOINT_KEY);
                assert!(self.transaction_open && self.lock_held);
                self.record("lock");
            }
            CheckpointOperation::Save(bindings) => {
                assert!(self.transaction_open && self.lock_held);
                assert_eq!(bindings.key, CHECKPOINT_KEY);
                assert_eq!(bindings.global_position, POSITION);
                assert_eq!(bindings.owner, "worker-a");
                assert_eq!(bindings.fencing_token, TOKEN);
                assert!(self.pending.replace(bindings.global_position).is_none());
                self.record("save");
            }
            CheckpointOperation::Commit => {
                assert!(self.lock_held);
                self.committed = self.pending.take();
                self.finish("commit");
            }
            CheckpointOperation::Rollback => {
                if self.refuse_rollback {
                    self.record("rollback-refused");
                    return Err(());
                }
                self.pending = None;
                self.finish("rollback");
            }
        }
        Ok(1)
    }

    async fn read_application_age_ms(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<f64>, Self::Error> {
        panic!("an empty page cannot inspect an application");
    }
}

impl SubscriptionApplicationTransaction<OwnedFounderCohortEvent> for Recorder<'_> {
    type Error = ();

    async fn begin(&mut self) -> Result<(), Self::Error> {
        self.start("begin-application");
        Ok(())
    }
    async fn ledger(
        &mut self,
        op: ApplicationOperation<'_>,
    ) -> Result<ApplicationReply, Self::Error> {
        assert!(self.transaction_open && self.lock_held);
        match op {
            ApplicationOperation::Insert { key, event, lease } => {
                assert_eq!((key, event.id), (CHECKPOINT_KEY, "evt_founder"));
                assert_eq!((lease.owner_id, lease.fencing_token), ("worker-a", TOKEN));
                self.record("insert-receipt");
                Ok(ApplicationReply::Status(Some("started".into())))
            }
            ApplicationOperation::ClearCascade { .. } => {
                self.record("clear-cascade");
                Ok(ApplicationReply::Affected(0))
            }
            ApplicationOperation::Complete { token, .. } => {
                assert_eq!(token, TOKEN);
                self.record("complete-receipt");
                Ok(ApplicationReply::Affected(1))
            }
            _ => panic!("unexpected ledger operation"),
        }
    }
    async fn apply(
        &mut self,
        event: &OwnedFounderCohortEvent,
    ) -> Result<SubscriptionHandlerProgress, Self::Error> {
        assert!(self.transaction_open && self.lock_held);
        assert_eq!(event.global_position, POSITION);
        self.record("claim");
        Ok(SubscriptionHandlerProgress::Complete {
            output_global_positions: None,
        })
    }
    async fn commit(&mut self) -> Result<(), Self::Error> {
        assert!(self.lock_held);
        self.finish("commit-application");
        Ok(())
    }
    async fn rollback(&mut self) -> Result<(), Self::Error> {
        self.finish("rollback-application");
        Ok(())
    }
}

impl SubscriptionStreamTarget<OwnedFounderCohortEvent> for Recorder<'_> {
    async fn read_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
    ) -> Result<Option<BlockedStreamRow>, Self::Error> {
        self.record("blocked-stream");
        Ok(None)
    }
    async fn record_deferred(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        assert!(self.transaction_open && self.lock_held);
        self.record("defer");
        Ok(())
    }
}

impl SubscriptionPoisonTarget<OwnedFounderCohortEvent> for Recorder<'_> {
    async fn upsert_poison_event(
        &mut self,
        _: &'static str,
        _: SubscriptionPoison<'_>,
        _: ApplicationEvent<'_>,
    ) -> Result<(), Self::Error> {
        assert!(self.transaction_open && self.lock_held);
        self.record("poison");
        Ok(())
    }
    async fn upsert_poison_blocked_stream(
        &mut self,
        _: &'static str,
        _: &str,
        _: &str,
        _: i64,
        _: i64,
    ) -> Result<(), Self::Error> {
        assert!(self.transaction_open && self.lock_held);
        self.record("poison-block");
        Ok(())
    }
}

struct RecordedSource<'a> {
    calls: &'a RefCell<Vec<&'static str>>,
    event: bool,
}

impl FounderClaimSource for RecordedSource<'_> {
    type Error = ();

    async fn read_head(
        &self,
        sql: &'static str,
        _: i64,
        table: &'static str,
    ) -> Result<Option<String>, Self::Error> {
        assert!(sql.contains("pg_advisory_xact_lock"));
        assert_eq!(table, "event_store_events");
        self.calls.borrow_mut().push("head");
        Ok(Some(POSITION.to_string()))
    }

    async fn read_claim_rows(
        &self,
        page: EventPageStatement<'_>,
    ) -> Result<Vec<FounderClaimPgRow>, Self::Error> {
        assert_eq!(
            page.params()[..2],
            [
                EventPageParam::Position(0),
                EventPageParam::Position(POSITION)
            ]
        );
        self.calls.borrow_mut().push("page");
        Ok(if self.event {
            vec![FounderClaimPgRow {
                event_id: "evt_founder".into(),
                stream_id: "identity.founders-cohort-global".into(),
                stream_version: 1,
                global_position: POSITION,
                event_type: "identity.founders-cohort.founder-number-claimed".into(),
                payload: serde_json::json!({
                    "accountId": "acct_founder",
                    "founderNumber": 1,
                    "qualifyingActType": "listing-created",
                    "qualifyingActId": "fixture-listing",
                    "claimedAt": "2026-01-01T00:00:00.000Z"
                }),
            }]
        } else {
            Vec::new()
        })
    }
}

fn run_pass(
    generation: Option<FounderReplayGeneration>,
    expire_on: Option<&'static str>,
) -> (
    Result<FounderPassResult, FounderReplayError<(), ()>>,
    Vec<&'static str>,
    Option<i64>,
) {
    run_interleaving(generation.clone(), generation, expire_on, false)
}

fn run_interleaving(
    generation: Option<FounderReplayGeneration>,
    generation_during_write: Option<FounderReplayGeneration>,
    expire_on: Option<&'static str>,
    event: bool,
) -> (
    Result<FounderPassResult, FounderReplayError<(), ()>>,
    Vec<&'static str>,
    Option<i64>,
) {
    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(29);
    let held = ready(acquire(FOUNDER_REPLAY_LEASE_NAME));
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation,
        generation_during_write,
        expire_on,
        refuse_rollback: false,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let result = ready(run_founder_replay(
        &mut target,
        &RecordedSource {
            calls: &calls,
            event,
        },
        &held,
        || monotonic_ms.get(),
        false,
        &mut IdleCheckpointClock::default(),
        || 0,
        |_| panic!("the success and admission-refusal cases do not reach handler failure"),
    ));
    assert!(target.pending.is_none());
    assert!(!target.transaction_open);
    let committed = target.committed;
    (result, calls.into_inner(), committed)
}

#[test]
fn replay_carries_the_held_fence_through_a_committed_idle_checkpoint() {
    let (result, calls, committed) = run_pass(Some(active_generation()), None);
    assert_eq!(
        result,
        Ok(FounderPassResult::Idle(IdleCheckpointResult {
            last_global_position: POSITION,
            checkpoint_persisted: true,
        }))
    );
    assert_eq!(
        calls,
        [
            "generation",
            "recovery",
            "head",
            "head",
            "page",
            "begin",
            "generation-lock",
            "lock",
            "save",
            "commit"
        ]
    );
    assert_eq!(committed, Some(POSITION));
}

const WAKE: chase_sets_platform_runtime::ProjectionWakeDemand<'static> =
    chase_sets_platform_runtime::ProjectionWakeDemand {
        intent_id: "founder-wake",
        required_position: POSITION,
    };

struct RecordedLease<'a>(
    &'a RefCell<Vec<&'static str>>,
    Option<(&'a FounderWakeHandoff, &'a Cell<u64>)>,
);

impl WorkerLeaseStore for RecordedLease<'_> {
    type Error = ();

    async fn acquire(
        &self,
        sql: &'static str,
        ids_and_ttl: [&str; 3],
        metadata: &serde_json::Value,
    ) -> Result<Option<WorkerLeaseRow>, Self::Error> {
        assert!(sql.contains("INSERT INTO platform_control_leases"));
        assert_eq!(ids_and_ttl, [FOUNDER_REPLAY_LEASE_NAME, "worker-a", "10"]);
        assert_eq!(
            *metadata,
            serde_json::json!({"runnerKind": "projection-group"})
        );
        self.0.borrow_mut().push("acquire");
        if let Some((wake, clock)) = self.1 {
            assert_eq!(
                wake.request(WAKE, clock.get() + 10, clock.get()),
                chase_sets_platform_runtime::WakeHandoffRequest::Parked
            );
        }
        Ok(Some(WorkerLeaseRow {
            lease_name: ids_and_ttl[0].to_owned(),
            owner_id: ids_and_ttl[1].to_owned(),
            fencing_token: TOKEN,
            expires_at_ms: 173,
        }))
    }

    async fn renew(
        &self,
        _: &'static str,
        _: [&str; 2],
        _: i64,
        _: &str,
    ) -> Result<u64, Self::Error> {
        panic!("the immediate pass does not reach the renewal deadline");
    }

    async fn release(
        &self,
        sql: &'static str,
        ids: [&str; 2],
        token: i64,
    ) -> Result<(), Self::Error> {
        assert!(sql.starts_with("DELETE FROM platform_control_leases"));
        assert!(sql.ends_with("AND fencing_token = $3::bigint"));
        assert_eq!(ids, [FOUNDER_REPLAY_LEASE_NAME, "worker-a"]);
        assert_eq!(token, TOKEN);
        let mut calls = self.0.borrow_mut();
        if self.1.is_some() {
            assert_eq!(calls.as_slice(), ["acquire"]);
        } else {
            assert!(matches!(
                calls.last(),
                Some(
                    &("acquire"
                        | "commit"
                        | "rollback"
                        | "commit-readiness"
                        | "rollback-readiness")
                )
            ));
        }
        calls.push("release");
        Ok(())
    }
}

#[test]
fn founder_wake_during_acquire_releases_the_unused_exact_lease() {
    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(20);
    let wake = FounderWakeHandoff::new(10);
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation: Some(active_generation()),
        generation_during_write: Some(active_generation()),
        expire_on: None,
        refuse_rollback: false,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let result = ready(run_founder_poll_session(
        &mut target,
        &RecordedSource {
            calls: &calls,
            event: true,
        },
        &RecordedLease(&calls, Some((&wake, &monotonic_ms))),
        &mut RecordedReadiness {
            calls: &calls,
            expire_during_notify: None,
            wake_during_notify: None,
            fault: ReadinessFault::None,
            drained: true,
        },
        &wake,
        FounderLeaseSettings {
            owner: "worker-a",
            ttl_ms: 10,
            renewal_interval_ms: 3,
        },
        || monotonic_ms.get(),
        |_| std::future::pending(),
        std::future::pending(),
        |_| panic!("wake handoff takes precedence over scheduler selection"),
        async |_, _, _| panic!("an unused lease publishes no runner status"),
        |_| panic!("the unused lease never reaches readiness"),
        false,
        &mut IdleCheckpointClock::default(),
        || 0,
        |_| panic!("the unused lease never reaches the handler"),
    ));
    assert_eq!(
        result,
        Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::WorkFinished,
            work: Some(FounderPollReport {
                completed_passes: 0,
                processed: 0,
                last_completed: None,
                stop: FounderPollStop::WakeHandoff,
            }),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        })
    );
    assert_eq!(calls.borrow().as_slice(), ["acquire", "release"]);
    assert_eq!(target.committed, None);
    assert!(wake.blocks_new_acquisition(21));
    assert!(!wake.complete(
        chase_sets_platform_runtime::ProjectionWakeDemand {
            required_position: POSITION - 1,
            ..WAKE
        },
        21
    ));
    assert!(wake.complete(WAKE, 21));
    assert!(!wake.blocks_new_acquisition(21));
}

#[test]
fn scheduled_founder_poll_composes_wake_parking_replay_failure_and_retry() {
    use chase_sets_platform_runtime::{ProjectionWakeDemand, WakeHandoffRequest};

    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(20);
    let runner = FounderPollRunner::new(
        FounderLeaseSettings {
            owner: "worker-a",
            ttl_ms: 10,
            renewal_interval_ms: 3,
        },
        1,
        None,
        None,
    );
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation: Some(active_generation()),
        generation_during_write: None,
        expire_on: None,
        refuse_rollback: false,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let tick = |target: &mut Recorder<'_>, at| {
        monotonic_ms.set(at);
        ready(runner.poll_due(
            target,
            &RecordedSource {
                calls: &calls,
                event: false,
            },
            &RecordedLease(&calls, None),
            &mut RecordedReadiness {
                calls: &calls,
                expire_during_notify: None,
                wake_during_notify: None,
                fault: ReadinessFault::None,
                drained: true,
            },
            || monotonic_ms.get(),
            |_| std::future::pending(),
            std::future::pending(),
            ignore_status,
            |_| panic!("not a productive pass"),
            false,
            &mut IdleCheckpointClock::default(),
            || 0,
            |_| panic!("not an application failure"),
        ))
    };
    assert_eq!(
        runner.request_wake(WAKE, 29, 20),
        WakeHandoffRequest::Parked
    );
    assert!(tick(&mut target, 20).is_none());
    assert!(!runner.complete_wake(
        ProjectionWakeDemand {
            required_position: POSITION - 1,
            ..WAKE
        },
        21
    ));
    assert!(tick(&mut target, 21).is_none());
    assert!(
        calls.borrow().is_empty(),
        "no lease or reads during wake parking"
    );
    assert!(runner.complete_wake(WAKE, 21));
    assert!(matches!(
        tick(&mut target, 21),
        Some(Ok(WorkerLeaseSession::Held {
            work: Some(FounderPollReport {
                stop: FounderPollStop::Failed(_),
                ..
            }),
            release: WorkerLeaseRelease::Attempted(Ok(())),
            ..
        }))
    ));
    assert_eq!(target.committed, None);
    {
        let mut calls = calls.borrow_mut();
        assert_eq!(calls.first(), Some(&"acquire"));
        assert_eq!(&calls[calls.len() - 2..], ["rollback", "release"]);
        calls.clear();
    }
    assert_eq!(
        runner.request_wake(WAKE, 30, 22),
        WakeHandoffRequest::Parked
    );
    assert!(runner.complete_wake(WAKE, 24));
    assert!(
        tick(&mut target, 25).is_none(),
        "terminal wake cannot waive backoff"
    );
    assert!(calls.borrow().is_empty());
    target.generation_during_write = Some(active_generation());
    assert!(matches!(
        tick(&mut target, 26),
        Some(Ok(WorkerLeaseSession::Held {
            work: Some(FounderPollReport {
                stop: FounderPollStop::Idle,
                completed_passes: 1,
                ..
            }),
            release: WorkerLeaseRelease::Attempted(Ok(())),
            ..
        }))
    ));
    assert_eq!(target.committed, Some(POSITION));
    let calls = calls.borrow();
    assert_eq!(calls.first(), Some(&"acquire"));
    assert_eq!(&calls[calls.len() - 2..], ["commit", "release"]);
}

#[test]
fn founder_worker_drives_wakes_and_heartbeats_and_drains_on_shutdown() {
    use chase_sets_platform_runtime::{ProjectionWakeDemand, WakeHandoffRequest};
    use std::{
        future::poll_fn,
        pin::pin,
        sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        },
        task::{Context, Poll, Wake, Waker},
    };

    struct WakeCount(AtomicUsize);
    impl Wake for WakeCount {
        fn wake(self: Arc<Self>) {
            self.wake_by_ref();
        }

        fn wake_by_ref(self: &Arc<Self>) {
            self.0.fetch_add(1, Ordering::Relaxed);
        }
    }

    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(20u64);
    let stopped = Cell::new(false);
    let attempts = Cell::new(0);
    let heartbeats = Cell::new(0);
    let heartbeat_errors = Cell::new(0);
    let status_states = RefCell::new(Vec::new());
    let heartbeat_drained = Cell::new(false);
    let release_heartbeat = Cell::new(false);
    let started = Cell::new(false);
    let worker = ready(FounderWorker::start(
        FounderWorkerSettings {
            lease: FounderLeaseSettings {
                owner: "worker-a",
                ttl_ms: 10,
                renewal_interval_ms: 3,
            },
            database_pool_max: 1,
            poll_interval_ms: 6,
            failure_base_ms: None,
            failure_max_ms: None,
            startup_retry: chase_sets_platform_runtime::StartupRetry::default(),
        },
        async |sql, [owner, kind, metadata]| {
            assert!(sql.contains("INSERT INTO platform_worker_heartbeats"));
            assert_eq!((owner, kind), ("worker-a", "platform-worker"));
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(metadata).unwrap()["consumedEventTypes"],
                serde_json::json!(["identity.founders-cohort.founder-number-claimed"])
            );
            if !started.replace(true) {
                calls.borrow_mut().push("heartbeat");
                return Ok(());
            }
            let count = heartbeats.get() + 1;
            heartbeats.set(count);
            match count {
                1 => Err("periodic heartbeat failed"),
                2 => {
                    poll_fn(|_| {
                        if release_heartbeat.get() {
                            heartbeat_drained.set(true);
                            Poll::Ready(Ok(()))
                        } else {
                            Poll::Pending
                        }
                    })
                    .await
                }
                _ => panic!("never start another write after shutdown"),
            }
        },
        || monotonic_ms.get(),
        async |_| panic!("fixture heartbeat succeeds"),
        |_| panic!("fixture heartbeat does not retry"),
    ))
    .unwrap();
    let runner = worker.runner();
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation: Some(active_generation()),
        generation_during_write: Some(active_generation()),
        expire_on: None,
        refuse_rollback: false,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let source = RecordedSource {
        calls: &calls,
        event: false,
    };
    let store = RecordedLease(&calls, None);
    let mut readiness = RecordedReadiness {
        calls: &calls,
        expire_during_notify: None,
        wake_during_notify: None,
        fault: ReadinessFault::None,
        drained: true,
    };
    let mut clock = IdleCheckpointClock::default();
    let wake_count = Arc::new(WakeCount(AtomicUsize::new(0)));
    let waker = Waker::from(Arc::clone(&wake_count));
    let mut cx = Context::from_waker(&waker);
    let other = ProjectionWakeDemand {
        intent_id: "other",
        ..WAKE
    };
    assert_eq!(
        runner.request_wake(WAKE, 29, 20),
        WakeHandoffRequest::Parked
    );
    assert_eq!(
        runner.request_wake(other, 29, 20),
        WakeHandoffRequest::Parked
    );
    {
        let mut drive = pin!(worker.run(
            &mut target,
            &source,
            &store,
            &mut readiness,
            || monotonic_ms.get(),
            |delay| {
                let deadline = monotonic_ms.get() + delay;
                let now = &monotonic_ms;
                poll_fn(move |_| {
                    if now.get() >= deadline {
                        Poll::Ready(())
                    } else {
                        Poll::Pending
                    }
                })
            },
            poll_fn(|_| if stopped.get() {
                Poll::Ready(())
            } else {
                Poll::Pending
            }),
            async |sql, binding| {
                assert!(sql.contains("INSERT INTO platform_runner_statuses"));
                assert_eq!(binding.runner_name, FOUNDER_RUNNER_NAME);
                assert_eq!(binding.runner_kind, FOUNDER_RUNNER_KIND);
                assert_eq!(binding.owner_id, "worker-a");
                assert_eq!(binding.fencing_token, TOKEN);
                assert_eq!(binding.last_processed, 0);
                assert_eq!(binding.last_error, None);
                match binding.state {
                    "running" => {
                        assert_eq!(calls.borrow().last(), Some(&"acquire"));
                    }
                    "caught-up" => {
                        assert_eq!(calls.borrow().last(), Some(&"commit"));
                    }
                    _ => panic!("unexpected status"),
                }
                status_states.borrow_mut().push(binding.state);
                Ok::<_, ()>(1)
            },
            |error| panic!("status write failed: {error:?}"),
            |error| {
                assert_eq!(error, "periodic heartbeat failed");
                heartbeat_errors.set(heartbeat_errors.get() + 1);
            },
            |_| panic!("idle pass publishes no readiness"),
            |result| {
                assert!(matches!(
                    result,
                    Ok(WorkerLeaseSession::Held {
                        work: Some(FounderPollReport {
                            stop: FounderPollStop::Idle,
                            ..
                        }),
                        release: WorkerLeaseRelease::Attempted(Ok(())),
                        ..
                    })
                ));
                attempts.set(attempts.get() + 1);
            },
            false,
            &mut clock,
            || 0,
            |_| panic!("idle pass applies no events"),
        ));
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!(calls.borrow().as_slice(), ["heartbeat"]);
        monotonic_ms.set(21);
        assert!(!runner.complete_wake(
            ProjectionWakeDemand {
                required_position: POSITION - 1,
                ..WAKE
            },
            21
        ));
        assert!(!runner.complete_wake(WAKE, 21));
        assert_eq!(wake_count.0.load(Ordering::Relaxed), 0);
        assert!(runner.complete_wake(other, 21));
        assert_eq!(wake_count.0.load(Ordering::Relaxed), 1);
        assert_eq!(
            runner.request_wake(WAKE, 29, 21),
            WakeHandoffRequest::Parked
        );
        assert!(runner.complete_wake(WAKE, 21));
        assert_eq!(wake_count.0.load(Ordering::Relaxed), 1, "nudges coalesce");
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!(attempts.get(), 1, "ran before the original timer deadline");
        assert_eq!(status_states.borrow().as_slice(), ["running", "caught-up"]);
        // A failed refresh neither bypasses a wake park nor stops later polling.
        monotonic_ms.set(5_019);
        assert_eq!(
            runner.request_wake(WAKE, 5_028, 5_019),
            WakeHandoffRequest::Parked
        );
        monotonic_ms.set(5_020);
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!(
            (attempts.get(), heartbeats.get(), heartbeat_errors.get()),
            (1, 1, 1)
        );
        monotonic_ms.set(5_021);
        assert!(runner.complete_wake(WAKE, 5_021));
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!(attempts.get(), 2);

        // The second refresh waits for its reply, but a real poll can run.
        monotonic_ms.set(10_019);
        assert_eq!(
            runner.request_wake(WAKE, 10_028, 10_019),
            WakeHandoffRequest::Parked
        );
        monotonic_ms.set(10_020);
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!((attempts.get(), heartbeats.get()), (2, 2));
        monotonic_ms.set(10_021);
        assert!(runner.complete_wake(WAKE, 10_021));
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!(attempts.get(), 3);
        assert!(!heartbeat_drained.get());

        // Stop wins the timer and waits on the submitted heartbeat.
        monotonic_ms.set(10_027);
        stopped.set(true);
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        monotonic_ms.set(20_020);
        assert_eq!(drive.as_mut().poll(&mut cx), Poll::Pending);
        assert_eq!((attempts.get(), heartbeats.get()), (3, 2));
        release_heartbeat.set(true);
        assert_eq!(
            drive.as_mut().poll(&mut cx),
            Poll::Ready(FounderPollLoopExit::Shutdown)
        );
    }
    assert!(heartbeat_drained.get());
    assert_eq!(
        (attempts.get(), heartbeats.get(), heartbeat_errors.get()),
        (3, 2, 1)
    );
    assert_eq!(target.committed, Some(POSITION));
    let calls = calls.borrow();
    assert_eq!(&calls[..2], ["heartbeat", "acquire"]);
    assert_eq!(status_states.borrow().as_slice(), ["running", "caught-up"]);
    assert_eq!(calls.iter().filter(|step| **step == "acquire").count(), 3);
    assert_eq!(&calls[calls.len() - 2..], ["commit", "release"]);
}

#[test]
fn idle_founder_poll_commits_under_the_canonical_fence_before_release() {
    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(29);
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation: Some(active_generation()),
        generation_during_write: Some(active_generation()),
        expire_on: None,
        refuse_rollback: false,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let result = run_recorded_poll(&mut target, &calls, &monotonic_ms);
    assert_eq!(
        result,
        Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::WorkFinished,
            work: Some(FounderPollReport {
                completed_passes: 1,
                processed: 0,
                last_completed: Some(FounderPassResult::Idle(IdleCheckpointResult {
                    last_global_position: POSITION,
                    checkpoint_persisted: true,
                })),
                stop: FounderPollStop::Idle,
            }),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        })
    );
    assert!(!target.transaction_open);
    assert_eq!(target.committed, Some(POSITION));
    let calls = calls.borrow();
    assert_eq!(calls.first(), Some(&"acquire"));
    assert_eq!(calls.last(), Some(&"release"));
}

fn run_recorded_poll(
    target: &mut Recorder<'_>,
    calls: &RefCell<Vec<&'static str>>,
    monotonic_ms: &Cell<u64>,
) -> Result<FounderPollSession<(), (), ()>, WorkerLeaseSessionError<()>> {
    run_recorded_idle_poll_with_readiness(
        target,
        calls,
        monotonic_ms,
        &mut RecordedReadiness {
            calls,
            expire_during_notify: None,
            wake_during_notify: None,
            fault: ReadinessFault::None,
            drained: true,
        },
    )
}

fn run_recorded_idle_poll_with_readiness(
    target: &mut Recorder<'_>,
    calls: &RefCell<Vec<&'static str>>,
    monotonic_ms: &Cell<u64>,
    readiness: &mut RecordedReadiness<'_>,
) -> Result<FounderPollSession<(), (), ()>, WorkerLeaseSessionError<()>> {
    ready(recorded_idle_poll(
        target,
        calls,
        monotonic_ms,
        readiness,
        std::future::pending(),
        ignore_status,
    ))
}

async fn recorded_idle_poll(
    target: &mut Recorder<'_>,
    calls: &RefCell<Vec<&'static str>>,
    monotonic_ms: &Cell<u64>,
    readiness: &mut RecordedReadiness<'_>,
    shutdown: impl std::future::Future<Output = ()>,
    publish_status: impl AsyncFnMut(&HeldWorkerLease, u64, LeasedRunnerStatus<'_>) -> bool,
) -> Result<FounderPollSession<(), (), ()>, WorkerLeaseSessionError<()>> {
    run_founder_poll_session(
        target,
        &RecordedSource {
            calls,
            event: false,
        },
        &RecordedLease(calls, None),
        readiness,
        &FounderWakeHandoff::new(10),
        FounderLeaseSettings {
            owner: "worker-a",
            ttl_ms: 10,
            renewal_interval_ms: 3,
        },
        || monotonic_ms.get(),
        |interval| {
            assert_eq!(interval, 3);
            std::future::pending()
        },
        shutdown,
        |boundary| {
            assert_eq!(boundary, FounderPollBoundary::Acquired);
            FounderPollDecision::Run
        },
        publish_status,
        |_| panic!("idle checkpoint attempts never publish readiness"),
        false,
        &mut IdleCheckpointClock::default(),
        || 0,
        |_| panic!("a checkpoint-only pass never classifies a handler error"),
    )
    .await
}

#[test]
fn status_failures_prevent_new_work_but_do_not_erase_committed_work() {
    use LeasedRunnerStatus::{Completed, Failed, Starting};
    for fail_at_start in [true, false] {
        let calls = RefCell::new(Vec::new());
        let monotonic_ms = Cell::new(29);
        let mut target = Recorder {
            calls: &calls,
            monotonic_ms: &monotonic_ms,
            generation: Some(active_generation()),
            generation_during_write: Some(active_generation()),
            expire_on: None,
            refuse_rollback: false,
            transaction_open: false,
            lock_held: false,
            pending: None,
            committed: None,
        };
        let mut readiness = RecordedReadiness {
            calls: &calls,
            expire_during_notify: None,
            wake_during_notify: None,
            fault: ReadinessFault::None,
            drained: true,
        };
        let mut status_calls = Vec::new();
        let session = ready(recorded_idle_poll(
            &mut target,
            &calls,
            &monotonic_ms,
            &mut readiness,
            std::future::pending(),
            async |_, _, status| match status {
                Starting => {
                    assert_eq!(calls.borrow().as_slice(), ["acquire"]);
                    status_calls.push("running");
                    !fail_at_start
                }
                Completed { processed: 0 } => {
                    assert_eq!(calls.borrow().last(), Some(&"commit"));
                    status_calls.push("caught-up");
                    false
                }
                Failed { message } => {
                    assert_eq!(message, "Could not publish Founder runner status.");
                    status_calls.push("error");
                    true
                }
                _ => panic!("unexpected status"),
            },
        ));
        let Ok(WorkerLeaseSession::Held {
            work: Some(report),
            release: WorkerLeaseRelease::Attempted(Ok(())),
            ..
        }) = session
        else {
            panic!("a drained status failure releases the same lease: {session:?}");
        };
        if fail_at_start {
            assert_eq!(status_calls, ["running", "error"]);
            assert_eq!(calls.borrow().as_slice(), ["acquire", "release"]);
            assert_eq!(report.completed_passes, 0);
            assert_eq!(
                report.stop,
                FounderPollStop::Failed(FounderReplayError::RunnerStatusUnavailable)
            );
            assert_eq!(target.committed, None);
        } else {
            assert_eq!(status_calls, ["running", "caught-up", "error"]);
            assert_eq!(report.completed_passes, 1);
            assert!(matches!(
                report.last_completed,
                Some(FounderPassResult::Idle(_))
            ));
            assert_eq!(report.stop, FounderPollStop::RunnerStatusUnavailable);
            assert_eq!(target.committed, Some(POSITION));
        }
    }
}

#[test]
fn shutdown_drains_a_submitted_status_before_releasing_without_replaying() {
    use std::{
        future::poll_fn,
        pin::pin,
        task::{Context, Poll, Waker},
    };
    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(29);
    let stop = Cell::new(false);
    let allow_status_reply = Cell::new(false);
    let submitted = Cell::new(false);
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation: Some(active_generation()),
        generation_during_write: Some(active_generation()),
        expire_on: None,
        refuse_rollback: false,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let mut readiness = RecordedReadiness {
        calls: &calls,
        expire_during_notify: None,
        wake_during_notify: None,
        fault: ReadinessFault::None,
        drained: true,
    };
    let mut session = pin!(recorded_idle_poll(
        &mut target,
        &calls,
        &monotonic_ms,
        &mut readiness,
        poll_fn(|_| if stop.get() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }),
        async |held, _, update| {
            assert_eq!(update, LeasedRunnerStatus::Starting);
            assert!(!submitted.replace(true));
            poll_fn(|_| {
                if allow_status_reply.get() {
                    assert!(!held.is_active(monotonic_ms.get()));
                    Poll::Ready(true)
                } else {
                    Poll::Pending
                }
            })
            .await
        },
    ));
    let cx = &mut Context::from_waker(Waker::noop());
    assert!(session.as_mut().poll(cx).is_pending());
    assert!(submitted.get());
    stop.set(true);
    assert!(session.as_mut().poll(cx).is_pending());
    assert_eq!(calls.borrow().as_slice(), ["acquire"]);
    allow_status_reply.set(true);
    assert!(matches!(
        session.as_mut().poll(cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::Shutdown,
            release: WorkerLeaseRelease::Attempted(Ok(())),
            ..
        }))
    ));
    assert_eq!(calls.borrow().as_slice(), ["acquire", "release"]);
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum ReadinessFault {
    None,
    Notify,
    CommitAndRollback,
}

struct RecordedReadiness<'a> {
    calls: &'a RefCell<Vec<&'static str>>,
    expire_during_notify: Option<&'a Cell<u64>>,
    wake_during_notify: Option<(&'a FounderWakeHandoff, &'a Cell<u64>)>,
    fault: ReadinessFault,
    drained: bool,
}

impl CheckpointReadyTransaction for RecordedReadiness<'_> {
    type Error = &'static str;

    fn checkpoint_ready_drained(&self) -> bool {
        self.drained
    }

    async fn begin(&mut self) -> Result<(), Self::Error> {
        assert!(self.drained);
        let mut calls = self.calls.borrow_mut();
        assert_eq!(calls.last(), Some(&"commit"));
        calls.push("readiness");
        self.drained = false;
        Ok(())
    }

    async fn upsert(
        &mut self,
        _: &'static str,
        bindings: [CheckpointReadyBinding<'_>; 12],
    ) -> Result<Vec<CheckpointReadyRow>, Self::Error> {
        use CheckpointReadyBinding::{Position, Text};
        assert!(!self.drained);
        assert_eq!(
            bindings[..5],
            [
                Text(CHECKPOINT_KEY),
                Text("identity"),
                Text("identity"),
                Text(FOUNDER_PROJECTION),
                Position(POSITION),
            ]
        );
        Ok(vec![CheckpointReadyRow {
            key: CHECKPOINT_KEY.into(),
            source: "identity".into(),
            target: "identity".into(),
            projection: FOUNDER_PROJECTION.into(),
            position: POSITION,
            cursor: None,
            correlation_id: None,
        }])
    }

    async fn execute(
        &mut self,
        statement: &'static str,
        bindings: &[CheckpointReadyBinding<'_>],
    ) -> Result<(), Self::Error> {
        use CheckpointReadyBinding::{Position, Text};
        if statement == "SELECT pg_notify($1, $2)" {
            let [
                Text("platform_projection_checkpoint_readiness"),
                Text(payload),
            ] = bindings
            else {
                panic!("expected the fixed readiness notification");
            };
            let payload: serde_json::Value = serde_json::from_str(payload).unwrap();
            assert_eq!(payload["payload"]["readyPosition"], POSITION.to_string());
            self.calls.borrow_mut().push("notify-readiness");
            if let Some((wake, clock)) = self.wake_during_notify {
                assert_eq!(
                    wake.request(WAKE, clock.get() + 10, clock.get()),
                    chase_sets_platform_runtime::WakeHandoffRequest::Parked
                );
            }
            if let Some(clock) = self.expire_during_notify {
                clock.set(30);
            }
            return if self.fault == ReadinessFault::Notify {
                Err("notification failed")
            } else {
                Ok(())
            };
        }
        assert_eq!(
            bindings,
            [Text(CHECKPOINT_KEY), Text("identity"), Position(POSITION)]
        );
        self.calls.borrow_mut().push("satisfy-waiters");
        Ok(())
    }

    async fn commit(&mut self) -> Result<(), Self::Error> {
        if self.fault == ReadinessFault::CommitAndRollback {
            self.calls.borrow_mut().push("commit-unconfirmed");
            return Err("commit unconfirmed");
        }
        self.calls.borrow_mut().push("commit-readiness");
        self.drained = true;
        Ok(())
    }

    async fn rollback(&mut self) -> Result<(), Self::Error> {
        if self.fault == ReadinessFault::CommitAndRollback {
            self.calls
                .borrow_mut()
                .push("readiness-rollback-unconfirmed");
            return Err("rollback unconfirmed");
        }
        self.calls.borrow_mut().push("rollback-readiness");
        self.drained = true;
        Ok(())
    }
}

#[test]
fn productive_founder_poll_publishes_after_checkpoint_commit_and_only_while_live() {
    use std::{
        pin::pin,
        task::{Context, Poll, Waker},
    };

    use ReadinessFault::{CommitAndRollback, None as NoFault, Notify};
    for (
        expire_on,
        fault,
        expire_during_notify,
        wake_during_notify,
        expect_ready,
        expect_committed,
    ) in [
        (None, NoFault, false, false, true, true),
        (None, Notify, false, false, true, true),
        (None, NoFault, true, false, true, true),
        (None, CommitAndRollback, false, false, true, true),
        (Some("commit"), NoFault, false, false, false, true),
        (Some("save"), NoFault, false, false, false, false),
        (None, NoFault, false, true, true, true),
        (None, CommitAndRollback, false, true, true, true),
    ] {
        let calls = RefCell::new(Vec::new());
        let monotonic_ms = Cell::new(20);
        let wake = FounderWakeHandoff::new(10);
        let mut target = Recorder {
            calls: &calls,
            monotonic_ms: &monotonic_ms,
            generation: Some(active_generation()),
            generation_during_write: Some(active_generation()),
            expire_on,
            refuse_rollback: false,
            transaction_open: false,
            lock_held: false,
            pending: None,
            committed: None,
        };
        let mut readiness = RecordedReadiness {
            calls: &calls,
            expire_during_notify: expire_during_notify.then_some(&monotonic_ms),
            wake_during_notify: wake_during_notify.then_some((&wake, &monotonic_ms)),
            fault,
            drained: true,
        };
        let mut errors = Vec::new();
        let result = {
            let mut clock = IdleCheckpointClock::default();
            let source = RecordedSource {
                calls: &calls,
                event: true,
            };
            let store = RecordedLease(&calls, None);
            let mut session = pin!(run_founder_poll_session(
                &mut target,
                &source,
                &store,
                &mut readiness,
                &wake,
                FounderLeaseSettings {
                    owner: "worker-a",
                    ttl_ms: 10,
                    renewal_interval_ms: 3
                },
                || monotonic_ms.get(),
                |_| std::future::pending(),
                std::future::pending(),
                |boundary| match boundary {
                    FounderPollBoundary::Acquired => FounderPollDecision::Run,
                    FounderPollBoundary::Productive { processed: 1 } => {
                        assert!(
                            !wake_during_notify && fault != CommitAndRollback,
                            "must stop before reselection"
                        );
                        FounderPollDecision::Yield
                    }
                    _ => panic!("unexpected Founder progress"),
                },
                ignore_status,
                |error| errors.push(error),
                false,
                &mut clock,
                || 0,
                |_| panic!("no application handler fails"),
            ));
            let cx = &mut Context::from_waker(Waker::noop());
            let mut polled = session.as_mut().poll(cx);
            if expect_committed && fault != CommitAndRollback && !wake_during_notify {
                assert_eq!(polled, Poll::Pending);
                polled = session.as_mut().poll(cx);
            }
            let Poll::Ready(Ok(WorkerLeaseSession::Held {
                work: Some(report),
                release,
                ..
            })) = polled
            else {
                panic!("expected one finished Founder ownership interval");
            };
            assert_eq!(
                release,
                if fault == CommitAndRollback {
                    WorkerLeaseRelease::WithheldUnconfirmedDrain
                } else {
                    WorkerLeaseRelease::Attempted(Ok(()))
                }
            );
            report
        };
        assert_eq!(target.committed, expect_committed.then_some(POSITION));
        if wake_during_notify {
            assert!(wake.blocks_new_acquisition(21));
            assert!(wake.complete(WAKE, 21));
            assert!(!wake.blocks_new_acquisition(21));
        }
        assert_eq!(result.completed_passes, u64::from(expect_committed));
        assert_eq!(calls.borrow().contains(&"readiness"), expect_ready);
        let expected_error = match fault {
            Notify => Some((
                CheckpointReadyErrorCause::Notify("notification failed"),
                None,
            )),
            CommitAndRollback => Some((
                CheckpointReadyErrorCause::CommitUnconfirmed("commit unconfirmed"),
                Some("rollback unconfirmed"),
            )),
            NoFault if expire_during_notify => Some((CheckpointReadyErrorCause::LeaseLost, None)),
            NoFault => None,
        };
        assert_eq!(
            errors
                .into_iter()
                .map(|error| (error.cause, error.rollback_failure))
                .collect::<Vec<_>>(),
            expected_error.into_iter().collect::<Vec<_>>()
        );
        if fault == CommitAndRollback {
            assert_eq!(result.stop, FounderPollStop::ReadinessDrainUnconfirmed);
            assert_eq!(result.processed, 1);
            assert!(!readiness.checkpoint_ready_drained());
            let total = calls.borrow().len();
            assert_eq!(
                &calls.borrow()[total - 5..],
                [
                    "readiness",
                    "satisfy-waiters",
                    "notify-readiness",
                    "commit-unconfirmed",
                    "readiness-rollback-unconfirmed"
                ]
            );
            assert_eq!(
                run_recorded_idle_poll_with_readiness(
                    &mut target,
                    &calls,
                    &monotonic_ms,
                    &mut readiness
                ),
                Err(WorkerLeaseSessionError::InvalidRequest)
            );
            assert_eq!(calls.borrow().len(), total);
            continue;
        }
        if expect_ready {
            let calls = calls.borrow();
            let readiness = calls.iter().position(|call| *call == "readiness").unwrap();
            assert_eq!(
                &calls[readiness..],
                &[
                    "readiness",
                    "satisfy-waiters",
                    "notify-readiness",
                    if fault == Notify || expire_during_notify {
                        "rollback-readiness"
                    } else {
                        "commit-readiness"
                    },
                    "release",
                ]
            );
            assert_eq!(
                result.stop,
                if expire_during_notify {
                    FounderPollStop::LeaseClosed
                } else if wake_during_notify {
                    FounderPollStop::WakeHandoff
                } else {
                    FounderPollStop::Yielded
                }
            );
        }
    }
}

#[test]
fn failed_founder_rollback_leaves_the_lease_to_expire_and_refuses_target_reuse() {
    let calls = RefCell::new(Vec::new());
    let monotonic_ms = Cell::new(20);
    let mut target = Recorder {
        calls: &calls,
        monotonic_ms: &monotonic_ms,
        generation: Some(active_generation()),
        generation_during_write: Some(active_generation()),
        expire_on: Some("save"),
        refuse_rollback: true,
        transaction_open: false,
        lock_held: false,
        pending: None,
        committed: None,
    };
    let result = run_recorded_poll(&mut target, &calls, &monotonic_ms);
    assert!(matches!(result, Ok(WorkerLeaseSession::Held {
        stop: WorkerLeaseStop::Expired,
        work: Some(FounderPollReport {
            completed_passes: 0,
            stop: FounderPollStop::Failed(FounderReplayError::Pass(FounderPassError::Idle(IdleCheckpointError::Write(error)))),
            ..
        }),
        release: WorkerLeaseRelease::WithheldUnconfirmedDrain,
    }) if error.cause == CheckpointWriteCause::LeaseLost
        && error.rollback_failure == Some(FounderReplayTargetError::Target(()))));
    assert!(target.transaction_open && target.lock_held);
    assert_eq!(target.committed, None);
    assert_eq!(calls.borrow().last(), Some(&"rollback-refused"));
    let total = calls.borrow().len();
    assert_eq!(
        run_recorded_poll(&mut target, &calls, &monotonic_ms),
        Err(WorkerLeaseSessionError::InvalidRequest)
    );
    assert_eq!(calls.borrow().len(), total);
}

#[test]
fn replay_rolls_back_a_checkpoint_saved_after_lease_expiry() {
    let (result, calls, committed) = run_pass(Some(active_generation()), Some("save"));
    assert!(
        matches!(result, Err(FounderReplayError::Pass(FounderPassError::Idle(
        IdleCheckpointError::Write(error)
    ))) if error.cause == CheckpointWriteCause::LeaseLost && error.rollback_failure.is_none())
    );
    assert_eq!(
        calls,
        [
            "generation",
            "recovery",
            "head",
            "head",
            "page",
            "begin",
            "generation-lock",
            "lock",
            "save",
            "rollback"
        ]
    );
    assert_eq!(committed, None);
}

#[test]
fn replay_never_reads_source_after_refused_generation_or_expired_checkpoint_read() {
    let (result, calls, committed) = run_pass(None, None);
    assert_eq!(
        result,
        Err(FounderReplayError::Admission(
            FounderReplayAdmissionError::IncumbentRecoveryRequired
        ))
    );
    assert_eq!(calls, ["generation"]);
    assert_eq!(committed, None);

    let (result, calls, committed) = run_pass(Some(active_generation()), Some("recovery"));
    assert_eq!(
        result,
        Err(FounderReplayError::Pass(FounderPassError::Prepare(
            PrepareSubscriptionReplayError::LeaseLost
        )))
    );
    assert_eq!(calls, ["generation", "recovery"]);
    assert_eq!(committed, None);
}

#[test]
fn a_completed_successor_rebuild_blocks_a_previously_admitted_application_and_checkpoint() {
    let newer = Some(FounderReplayGeneration {
        active_generation: 4,
        ..active_generation()
    });
    let (result, calls, committed) =
        run_interleaving(Some(active_generation()), newer.clone(), None, true);
    assert!(
        matches!(result, Err(FounderReplayError::Pass(FounderPassError::Apply(
        ApplySubscriptionPageError::Event(MatchedSubscriptionEventError::Application(error))
    ))) if error.cause == ApplySubscriptionEventCause::Begin(FounderReplayTargetError::GenerationChanged)
        && error.rollback_failure.is_none())
    );
    assert_eq!(
        calls,
        [
            "generation",
            "recovery",
            "head",
            "head",
            "page",
            "blocked-stream",
            "begin-application",
            "generation-lock",
            "rollback-application",
        ]
    );
    assert_eq!(committed, None);

    let (result, calls, committed) =
        run_interleaving(Some(active_generation()), newer, None, false);
    assert!(
        matches!(result, Err(FounderReplayError::Pass(FounderPassError::Idle(
        IdleCheckpointError::Write(error)
    ))) if error.cause == CheckpointWriteCause::Transport(FounderReplayTargetError::GenerationChanged)
        && error.rollback_failure.is_none())
    );
    assert_eq!(
        calls,
        [
            "generation",
            "recovery",
            "head",
            "head",
            "page",
            "begin",
            "generation-lock",
            "rollback",
        ]
    );
    assert_eq!(committed, None);
}

#[test]
fn an_unchanged_generation_is_locked_before_receipt_and_projection_writes() {
    let (result, calls, committed) = run_interleaving(
        Some(active_generation()),
        Some(active_generation()),
        None,
        true,
    );
    assert!(
        matches!(result, Ok(FounderPassResult::Applied(page)) if page.processed == 1 && page.last_checkpointed_global_position == POSITION)
    );
    assert_eq!(
        calls,
        [
            "generation",
            "recovery",
            "head",
            "head",
            "page",
            "blocked-stream",
            "begin-application",
            "generation-lock",
            "insert-receipt",
            "claim",
            "clear-cascade",
            "complete-receipt",
            "commit-application",
            "begin",
            "generation-lock",
            "lock",
            "save",
            "commit",
        ]
    );
    assert_eq!(committed, Some(POSITION));
}

#[test]
fn a_reset_in_progress_refuses_the_lock_even_before_the_active_generation_advances() {
    let rebuilding = FounderReplayGeneration {
        rebuilding_generation: Some(4),
        state: "rebuilding".to_owned(),
        ..active_generation()
    };
    let (result, calls, committed) =
        run_interleaving(Some(active_generation()), Some(rebuilding), None, true);
    assert!(
        matches!(result, Err(FounderReplayError::Pass(FounderPassError::Apply(
        ApplySubscriptionPageError::Event(MatchedSubscriptionEventError::Application(error))
    ))) if error.cause == ApplySubscriptionEventCause::Begin(FounderReplayTargetError::GenerationChanged))
    );
    assert_eq!(
        &calls[6..],
        [
            "begin-application",
            "generation-lock",
            "rollback-application"
        ]
    );
    assert_eq!(committed, None);
}

#[test]
fn expiration_while_waiting_on_the_generation_lock_rolls_back_without_writes() {
    let (result, calls, committed) = run_pass(Some(active_generation()), Some("generation-lock"));
    assert!(
        matches!(result, Err(FounderReplayError::Pass(FounderPassError::Idle(
        IdleCheckpointError::Write(error)
    ))) if error.cause == CheckpointWriteCause::Transport(FounderReplayTargetError::LeaseLost)
        && error.rollback_failure.is_none())
    );
    assert_eq!(
        calls,
        [
            "generation",
            "recovery",
            "head",
            "head",
            "page",
            "begin",
            "generation-lock",
            "rollback",
        ]
    );
    assert_eq!(committed, None);
}

#[test]
fn deferred_and_poison_writes_also_require_a_live_locked_generation() {
    let seen = RefCell::new(Vec::new());
    let time = Cell::new(29);
    let event = ApplicationEvent {
        id: "evt_founder",
        stream_id: "identity.founders-cohort-global",
        stream_version: 1,
        global_position: POSITION,
        event_type: "identity.founders-cohort.founder-number-claimed",
    };
    for operation in ["defer", "poison", "poison-block"] {
        for change in [false, true] {
            seen.borrow_mut().clear();
            let mut recorder = Recorder {
                calls: &seen,
                monotonic_ms: &time,
                generation: None,
                generation_during_write: Some(FounderReplayGeneration {
                    active_generation: if change { 4 } else { 3 },
                    ..active_generation()
                }),
                expire_on: None,
                refuse_rollback: false,
                transaction_open: false,
                lock_held: false,
                pending: None,
                committed: None,
            };
            let active = || time.get() < 30;
            let mut fenced =
                GenerationFencedTarget::new(&mut recorder, active_generation(), &active);
            let result = match operation {
                "defer" => ready(fenced.record_deferred(
                    "defer",
                    CHECKPOINT_KEY,
                    event.stream_id,
                    POSITION,
                    1,
                )),
                "poison" => ready(fenced.upsert_poison_event(
                    "poison",
                    SubscriptionPoison {
                        projection_key: CHECKPOINT_KEY,
                        projection_name: FOUNDER_PROJECTION,
                        target_context_name: FOUNDER_CONTEXT,
                        source_context_name: FOUNDER_CONTEXT,
                        subscription_version: 1,
                        message: "fixture refusal",
                        stack: None,
                    },
                    event,
                )),
                _ => ready(fenced.upsert_poison_blocked_stream(
                    "block",
                    CHECKPOINT_KEY,
                    event.stream_id,
                    POSITION,
                    1,
                )),
            };
            if change {
                assert_eq!(result, Err(FounderReplayTargetError::GenerationChanged));
                assert_eq!(
                    seen.borrow().as_slice(),
                    [
                        "begin-application",
                        "generation-lock",
                        "rollback-application"
                    ]
                );
            } else {
                assert_eq!(result, Ok(()));
                assert_eq!(
                    seen.borrow().as_slice(),
                    [
                        "begin-application",
                        "generation-lock",
                        operation,
                        "commit-application"
                    ]
                );
            }
            assert!(!recorder.transaction_open);
        }
    }
}
