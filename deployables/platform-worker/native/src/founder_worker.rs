use std::{
    cell::{Cell, RefCell},
    future::{Future, poll_fn},
    num::NonZeroU64,
    pin::pin,
    task::Poll,
};

use chase_sets_bounded_context_runtime::{IdleCheckpointClock, SubscriptionHandlerFailureEvidence};
use chase_sets_identity_founders_cohort_worker::{FounderClaimSource, selection};
use chase_sets_platform_runtime::{
    CheckpointReadyError, CheckpointReadyTransaction, DEFAULT_RUNNER_STATUS_HEARTBEAT_MS,
    RunnerCapacity, RunnerGroupCapacity, RunnerStatusBindings, RunnerStatusError, StartupRetry,
    StartupRetryFailure, SubscriptionEventTypes, WorkerHeartbeat, WorkerLeaseStore,
    WorkerRunnerStatus, WorkerStartup, WorkerStartupError,
};
use serde_json::{Map, json};

use crate::{
    FOUNDER_REPLAY_LEASE_NAME, FOUNDER_RUNNER_KIND, FOUNDER_RUNNER_NAME, FounderLeaseSettings,
    FounderPollLoopExit, FounderPollResult, FounderPollRunner, FounderReplayTarget,
};

const WORKER_KIND: &str = "platform-worker";
static FOUNDER_CAPACITY: [RunnerGroupCapacity<'static>; 1] = [RunnerGroupCapacity {
    name: "founder-poll",
    runner_count: 1,
    max_concurrent_runners: 1,
    reserved_runner_slots: 0,
    reserved_runner_count: 0,
    shared_runner_count: 1,
}];

#[derive(Clone, Copy, Debug)]
pub struct FounderWorkerSettings<'a> {
    pub lease: FounderLeaseSettings<'a>,
    pub database_pool_max: u32,
    pub poll_interval_ms: u64,
    pub failure_base_ms: Option<u64>,
    pub failure_max_ms: Option<u64>,
    pub startup_retry: StartupRetry,
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderWorkerStartupError<E> {
    InvalidSettings,
    Admission(WorkerStartupError<E>),
}

/// The admitted, single-projection slice. It uses the same worker ID for the
/// heartbeat and fenced lease and reports only its actual subscription.
/// The host owns that ID, bootstrapped stores and bounded IO.
/// This is not suitable as a replacement for the full incumbent cohort.
pub struct FounderWorker<'a, W> {
    runner: FounderPollRunner<'a>,
    heartbeat: WorkerHeartbeat<'a>,
    capacity: RunnerCapacity<'static>,
    heartbeat_interval_ms: NonZeroU64,
    heartbeat_writer: RefCell<Option<W>>,
}

impl<'a, W> FounderWorker<'a, W> {
    /// No poll runner is returned before validation and the first successful
    /// heartbeat. The host supplies the already-bound control-plane writer;
    /// this constructor cannot open a connection or select a credential.
    pub async fn start<E>(
        settings: FounderWorkerSettings<'a>,
        mut write_heartbeat: W,
        monotonic_ms: impl FnMut() -> u64,
        sleep_ms: impl AsyncFnMut(u64),
        on_retry: impl FnMut(StartupRetryFailure<'_, E>),
    ) -> Result<Self, FounderWorkerStartupError<E>>
    where
        W: AsyncFnMut(&'static str, [&str; 3]) -> Result<(), E>,
    {
        let lease = settings.lease;
        if lease.owner.trim().is_empty()
            || settings.poll_interval_ms == 0
            || lease.renewal_interval_ms == 0
            || lease.renewal_interval_ms >= lease.ttl_ms
        {
            return Err(FounderWorkerStartupError::InvalidSettings);
        }
        let heartbeat = WorkerHeartbeat::new(
            lease.owner,
            WORKER_KIND,
            Map::from_iter([(
                "runnerCount".into(),
                json!(FOUNDER_CAPACITY[0].runner_count),
            )]),
        )
        .report_subscriptions(&[SubscriptionEventTypes {
            event_types: Some(selection().event_types),
            handler_keys: &[],
        }]);
        let capacity = WorkerStartup {
            name: "Founder worker",
            database_pool_max: settings.database_pool_max,
            groups: &FOUNDER_CAPACITY,
            allow_over_pool_capacity: false,
            retry: settings.startup_retry,
        }
        .admit(
            async |_| heartbeat.record(&mut write_heartbeat).await,
            monotonic_ms,
            sleep_ms,
            on_retry,
        )
        .await
        .map_err(FounderWorkerStartupError::Admission)?;

        Ok(Self {
            runner: FounderPollRunner::new(
                lease,
                settings.poll_interval_ms,
                settings.failure_base_ms,
                settings.failure_max_ms,
            ),
            heartbeat,
            capacity,
            heartbeat_interval_ms: NonZeroU64::new((lease.ttl_ms / 3).max(5_000))
                .expect("heartbeat has a 5 second minimum"),
            heartbeat_writer: RefCell::new(Some(write_heartbeat)),
        })
    }

    pub fn runner(&self) -> &FounderPollRunner<'a> {
        &self.runner
    }

    pub fn capacity(&self) -> &RunnerCapacity<'static> {
        &self.capacity
    }

    pub fn heartbeat_interval_ms(&self) -> u64 {
        self.heartbeat_interval_ms.get()
    }

    /// Drive both loops to completion. A heartbeat failure is reported and
    /// retried on the normal cadence; it is not a projection failure.
    /// On shutdown neither loop starts new work, and submitted IO drains.
    /// Bind the runner-status writer to the existing control plane with a
    /// finite operation deadline. It returns PostgreSQL's affected row count.
    #[allow(clippy::too_many_arguments)]
    pub async fn run<S, D, L, R, E, SE, Timer>(
        &self,
        target: &mut D,
        source: &S,
        store: &L,
        readiness: &mut R,
        monotonic_ms: impl Fn() -> u64,
        wait_ms: impl Fn(u64) -> Timer,
        shutdown: impl Future<Output = ()>,
        mut write_runner_status: impl AsyncFnMut(
            &'static str,
            RunnerStatusBindings<'_>,
        ) -> Result<u64, SE>,
        mut on_runner_status_error: impl FnMut(RunnerStatusError<SE>),
        on_heartbeat_error: impl FnMut(E),
        on_readiness_error: impl FnMut(CheckpointReadyError<R::Error>),
        on_poll_result: impl FnMut(FounderPollResult<D::Error, S::Error, L::Error>),
        settle_idle_checkpoints: bool,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
    ) -> FounderPollLoopExit
    where
        S: FounderClaimSource,
        D: FounderReplayTarget,
        L: WorkerLeaseStore,
        R: CheckpointReadyTransaction,
        Timer: Future<Output = ()>,
        W: AsyncFnMut(&'static str, [&str; 3]) -> Result<(), E>,
    {
        let Some(write_heartbeat) = self.heartbeat_writer.borrow_mut().take() else {
            return FounderPollLoopExit::AlreadyStarted;
        };
        let stopped = Cell::new(false);
        let observe_stop = || {
            poll_fn(|_| {
                if stopped.get() {
                    Poll::Ready(())
                } else {
                    Poll::Pending
                }
            })
        };
        let mut heartbeat = pin!(self.heartbeat.maintain(
            self.heartbeat_interval_ms,
            &monotonic_ms,
            &wait_ms,
            observe_stop(),
            write_heartbeat,
            on_heartbeat_error,
        ));
        let mut runner_status = WorkerRunnerStatus::new(
            FOUNDER_RUNNER_NAME,
            FOUNDER_RUNNER_KIND,
            FOUNDER_REPLAY_LEASE_NAME,
            DEFAULT_RUNNER_STATUS_HEARTBEAT_MS,
        );
        let mut runner = pin!(self.runner.run(
            target,
            source,
            store,
            readiness,
            &monotonic_ms,
            &wait_ms,
            observe_stop(),
            async |held, now, status| {
                match runner_status
                    .publish(held, || now, status, &mut write_runner_status)
                    .await
                {
                    Ok(_) => true,
                    Err(RunnerStatusError::InactiveLease) => false,
                    Err(error) => {
                        on_runner_status_error(error);
                        false
                    }
                }
            },
            on_readiness_error,
            on_poll_result,
            settle_idle_checkpoints,
            clock,
            now_ms,
            failure_evidence,
        ));
        let mut shutdown = pin!(shutdown);
        let mut heartbeat_drained = false;
        let mut exit = None;
        poll_fn(|cx| {
            if !stopped.get() && shutdown.as_mut().poll(cx).is_ready() {
                stopped.set(true);
            }
            if exit.is_none()
                && let Poll::Ready(reason) = runner.as_mut().poll(cx)
            {
                stopped.set(true);
                exit = Some(reason);
            }
            if !heartbeat_drained {
                heartbeat_drained = heartbeat.as_mut().poll(cx).is_ready();
            }
            match (heartbeat_drained, exit) {
                (true, Some(reason)) => Poll::Ready(reason),
                _ => Poll::Pending,
            }
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use std::{
        cell::Cell,
        future::{Future, poll_fn},
        pin::pin,
        task::{Context, Poll, Waker},
    };

    use super::*;

    fn settings() -> FounderWorkerSettings<'static> {
        FounderWorkerSettings {
            lease: FounderLeaseSettings {
                owner: "founder-fixture",
                ttl_ms: 30_000,
                renewal_interval_ms: 10_000,
            },
            database_pool_max: 1,
            poll_interval_ms: 100,
            failure_base_ms: None,
            failure_max_ms: None,
            startup_retry: StartupRetry::new(5, 5),
        }
    }

    #[test]
    fn verifies_capacity_and_settings_before_writing_a_heartbeat() {
        let start = |settings| {
            FounderWorker::start(
                settings,
                async |_, _| -> Result<(), ()> { panic!("must reject before control-plane IO") },
                || 0,
                async |_| panic!("validation is not retryable"),
                |_| panic!("validation is not an attempted heartbeat"),
            )
        };
        let mut cx = Context::from_waker(Waker::noop());
        let mut invalid = settings();
        invalid.lease.renewal_interval_ms = invalid.lease.ttl_ms;
        assert!(matches!(
            pin!(start(invalid)).poll(&mut cx),
            Poll::Ready(Err(FounderWorkerStartupError::InvalidSettings))
        ));
        let mut exhausted = settings();
        exhausted.database_pool_max = 0;
        assert!(matches!(
            pin!(start(exhausted)).poll(&mut cx),
            Poll::Ready(Err(FounderWorkerStartupError::Admission(
                WorkerStartupError::Capacity(_)
            )))
        ));
    }

    #[test]
    fn first_heartbeat_must_commit_and_report_the_exact_subscription() {
        // The Discovery backends enable serde_json/preserve_order across this
        // feature build. Pin the exact JSONB bind in both configurations.
        #[cfg(feature = "discovery-projections")]
        const METADATA: &str = r#"{"runnerCount":1,"consumedEventTypes":["identity.founders-cohort.founder-number-claimed"]}"#;
        #[cfg(not(feature = "discovery-projections"))]
        const METADATA: &str = r#"{"consumedEventTypes":["identity.founders-cohort.founder-number-claimed"],"runnerCount":1}"#;
        let attempts = Cell::new(0);
        let elapsed = Cell::new(0);
        let retry_elapsed = Cell::new(false);
        let heartbeat_committed = Cell::new(false);
        let write = async |sql: &'static str, bindings: [&str; 3]| {
            assert!(sql.starts_with("INSERT INTO platform_worker_heartbeats "));
            assert_eq!(bindings, ["founder-fixture", "platform-worker", METADATA]);
            let attempt = attempts.get() + 1;
            attempts.set(attempt);
            if attempt == 1 {
                return Err("startup unavailable");
            }
            poll_fn(|_| {
                if heartbeat_committed.get() {
                    Poll::Ready(Ok(()))
                } else {
                    Poll::Pending
                }
            })
            .await
        };
        let mut startup = pin!(FounderWorker::start(
            settings(),
            &write,
            || elapsed.get(),
            async |delay| {
                assert_eq!(delay, 5);
                poll_fn(|_| {
                    if retry_elapsed.get() {
                        elapsed.set(delay);
                        Poll::Ready(())
                    } else {
                        Poll::Pending
                    }
                })
                .await;
            },
            |event| {
                assert_eq!(event.next_delay_ms, Some(5));
                assert_eq!(*event.error, "startup unavailable");
            },
        ));
        let mut cx = Context::from_waker(Waker::noop());
        assert!(
            startup.as_mut().poll(&mut cx).is_pending(),
            "wait for retry timer"
        );
        assert_eq!(attempts.get(), 1);
        retry_elapsed.set(true);
        assert!(
            startup.as_mut().poll(&mut cx).is_pending(),
            "wait for heartbeat commit"
        );
        assert_eq!(attempts.get(), 2);
        heartbeat_committed.set(true);
        let Poll::Ready(Ok(worker)) = startup.as_mut().poll(&mut cx) else {
            panic!("committed heartbeat must admit the worker");
        };
        assert_eq!(worker.capacity().configured_runner_concurrency, 1);
        assert_eq!(worker.heartbeat_interval_ms(), 10_000);
        assert_eq!(attempts.get(), 2);
    }
}
