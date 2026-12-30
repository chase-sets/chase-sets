use std::{
    cell::{Cell, RefCell},
    future::{Future, poll_fn},
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_bounded_context_runtime::{IdleCheckpointClock, SubscriptionHandlerFailureEvidence};
use chase_sets_identity_founders_cohort_worker::FounderClaimSource;
use chase_sets_platform_runtime::{
    CheckpointReadyError, CheckpointReadyTransaction, HeldWorkerLease, LeasedRunnerStatus,
    ProjectionWakeDemand, RunnerDeclaration, RunnerOutcome, ScheduledRunner, WakeHandoffRequest,
    WorkerLeaseRelease, WorkerLeaseSession, WorkerLeaseSessionError, WorkerLeaseStop,
    WorkerLeaseStore, WorkerSchedule, WorkerScheduleHost,
};

use crate::{
    FounderLeaseSettings, FounderPollDecision, FounderPollReport, FounderPollSession,
    FounderPollStop, FounderReplayTarget, FounderWakeHandoff, run_founder_poll_session,
};

static FOUNDER_RUNNERS: [RunnerDeclaration<'static>; 1] = [RunnerDeclaration {
    name: crate::FOUNDER_RUNNER_NAME,
    reserved_capacity: false,
}];

pub type FounderPollResult<T, S, L> =
    Result<FounderPollSession<T, S, L>, WorkerLeaseSessionError<L>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FounderPollLoopExit {
    Shutdown,
    AlreadyStarted,
}

/// Runs the Founder projection within a locally driven, single-runner poll loop.
/// The host supplies the bounded stores, timer, stop signal and terminal-wake
/// notifications. This does not start a worker process or select a database.
pub struct FounderPollRunner<'a> {
    settings: FounderLeaseSettings<'a>,
    poll_interval_ms: u64,
    schedule: RefCell<WorkerSchedule<'static>>,
    wake: FounderWakeHandoff,
    run_started: Cell<bool>,
    nudge: PollNudge,
}

impl<'a> FounderPollRunner<'a> {
    pub(crate) fn new(
        settings: FounderLeaseSettings<'a>,
        poll_interval_ms: u64,
        failure_base_ms: Option<u64>,
        failure_max_ms: Option<u64>,
    ) -> Self {
        Self {
            settings,
            poll_interval_ms,
            schedule: RefCell::new(WorkerSchedule::new(
                &FOUNDER_RUNNERS,
                1,
                0,
                poll_interval_ms,
                failure_base_ms,
                failure_max_ms,
            )),
            wake: FounderWakeHandoff::new(settings.ttl_ms),
            run_started: Cell::new(false),
            nudge: PollNudge::default(),
        }
    }

    pub fn request_wake(
        &self,
        demand: ProjectionWakeDemand<'_>,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> WakeHandoffRequest {
        self.wake.request(demand, expires_at_ms, now_ms)
    }

    /// Schedules one prompt tick when the last exact wake completes.
    pub fn complete_wake(&self, demand: ProjectionWakeDemand<'_>, now_ms: u64) -> bool {
        let completed = self.wake.complete(demand, now_ms);
        if completed {
            self.nudge.request();
        }
        completed
    }

    /// Drive one instance through shutdown. The stop future is latched and
    /// shared with the active lease session: stop never drops submitted work.
    /// Transport operations still need the host's normal deadlines and drain
    /// guarantees. Discard an instance after shutdown or a dropped run.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn run<S, D, L, R, Timer>(
        &self,
        target: &mut D,
        source: &S,
        store: &L,
        readiness: &mut R,
        monotonic_ms: impl Fn() -> u64,
        wait_ms: impl Fn(u64) -> Timer,
        shutdown: impl Future<Output = ()>,
        mut publish_status: impl AsyncFnMut(&HeldWorkerLease, u64, LeasedRunnerStatus<'_>) -> bool,
        mut on_readiness_error: impl FnMut(CheckpointReadyError<R::Error>),
        mut on_poll_result: impl FnMut(FounderPollResult<D::Error, S::Error, L::Error>),
        settle_idle_checkpoints: bool,
        clock: &mut IdleCheckpointClock,
        mut now_ms: impl FnMut() -> i64,
        mut failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
    ) -> FounderPollLoopExit
    where
        S: FounderClaimSource,
        D: FounderReplayTarget,
        L: WorkerLeaseStore,
        R: CheckpointReadyTransaction,
        Timer: Future<Output = ()>,
    {
        if self.run_started.replace(true) {
            return FounderPollLoopExit::AlreadyStarted;
        }
        let mut shutdown = pin!(shutdown);
        let stopped = Cell::new(false);
        let mut stop = |cx: &mut Context<'_>| {
            if !stopped.get() && shutdown.as_mut().poll(cx).is_ready() {
                stopped.set(true);
            }
            if stopped.get() {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        };

        loop {
            let should_stop = poll_fn(|cx| Poll::Ready(stop(cx).is_ready())).await;
            if should_stop {
                return FounderPollLoopExit::Shutdown;
            }
            if let Some(result) = self
                .poll_due(
                    target,
                    source,
                    store,
                    readiness,
                    &monotonic_ms,
                    &wait_ms,
                    poll_fn(&mut stop),
                    &mut publish_status,
                    &mut on_readiness_error,
                    settle_idle_checkpoints,
                    clock,
                    &mut now_ms,
                    &mut failure_evidence,
                )
                .await
            {
                on_poll_result(result);
            }
            if stopped.get() {
                return FounderPollLoopExit::Shutdown;
            }

            let mut timer = pin!(wait_ms(self.poll_interval_ms));
            let idle = IdlePollWait(&self.nudge);
            let proceed = poll_fn(|cx| {
                // Shutdown wins over both an expired timer and a wake nudge.
                if stop(cx).is_ready() {
                    return Poll::Ready(false);
                }
                if idle.0.pending.replace(false) {
                    return Poll::Ready(true);
                }
                idle.0.register(cx.waker());
                timer.as_mut().poll(cx).map(|()| true)
            })
            .await;
            if !proceed {
                return FounderPollLoopExit::Shutdown;
            }
        }
    }

    /// None means the runner was ineligible or busy; no lease was requested.
    /// Drive an admitted call to completion, using shutdown instead of dropping
    /// its future. A dropped call leaves the ticket outstanding to fail closed.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn poll_due<S, D, L, R, Timer>(
        &self,
        target: &mut D,
        source: &S,
        store: &L,
        readiness: &mut R,
        monotonic_ms: impl Fn() -> u64,
        wait_ms: impl Fn(u64) -> Timer,
        shutdown: impl Future<Output = ()>,
        publish_status: impl AsyncFnMut(&HeldWorkerLease, u64, LeasedRunnerStatus<'_>) -> bool,
        on_readiness_error: impl FnMut(CheckpointReadyError<R::Error>),
        settle_idle_checkpoints: bool,
        clock: &mut IdleCheckpointClock,
        now_ms: impl FnMut() -> i64,
        failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
    ) -> Option<FounderPollResult<D::Error, S::Error, L::Error>>
    where
        S: FounderClaimSource,
        D: FounderReplayTarget,
        L: WorkerLeaseStore,
        R: CheckpointReadyTransaction,
        Timer: Future<Output = ()>,
    {
        let mut selection = FounderSelection {
            wake: &self.wake,
            ticket: None,
        };
        let selected_at = monotonic_ms();
        self.schedule
            .borrow_mut()
            .schedule(selected_at, &mut selection);
        let ticket = selection.ticket?;
        let result = run_founder_poll_session(
            target,
            source,
            store,
            readiness,
            &self.wake,
            self.settings,
            &monotonic_ms,
            wait_ms,
            shutdown,
            // There is no competing runner in this loop. Productive passes
            // can keep the existing fence until idle, wake, or shutdown.
            |_| FounderPollDecision::Run,
            publish_status,
            on_readiness_error,
            settle_idle_checkpoints,
            clock,
            now_ms,
            failure_evidence,
        )
        .await;
        let finished_at = monotonic_ms();
        self.schedule
            .borrow_mut()
            .complete(ticket, outcome(&result), finished_at)
            .expect("only this scheduler can mint its ticket");
        Some(result)
    }
}

#[derive(Default)]
struct PollNudge {
    pending: Cell<bool>,
    waiter: RefCell<Option<Waker>>,
}

impl PollNudge {
    fn request(&self) {
        self.pending.set(true);
        let waiter = self.waiter.borrow_mut().take();
        if let Some(waiter) = waiter {
            waiter.wake();
        }
    }

    fn register(&self, waker: &Waker) {
        let mut waiter = self.waiter.borrow_mut();
        if waiter
            .as_ref()
            .is_none_or(|current| !current.will_wake(waker))
        {
            *waiter = Some(waker.clone());
        }
    }
}

struct IdlePollWait<'a>(&'a PollNudge);

impl Drop for IdlePollWait<'_> {
    fn drop(&mut self) {
        self.0.waiter.borrow_mut().take();
    }
}

struct FounderSelection<'a> {
    wake: &'a FounderWakeHandoff,
    ticket: Option<ScheduledRunner>,
}

impl WorkerScheduleHost for FounderSelection<'_> {
    fn blocks_new_acquisition(&mut self, _: usize, now_ms: u64) -> bool {
        self.wake.blocks_new_acquisition(now_ms)
    }

    fn has_positive_priority(&mut self, _: usize) -> bool {
        // A single runner has no competing priority.
        false
    }

    fn start(&mut self, runner: ScheduledRunner) {
        self.ticket = Some(runner);
    }
}

fn outcome<T, S, L>(result: &FounderPollResult<T, S, L>) -> RunnerOutcome {
    use RunnerOutcome::{Completed, Failed, LeaseMiss};
    let Ok(WorkerLeaseSession::Held {
        stop,
        work,
        release,
    }) = result
    else {
        return if result.is_err() { Failed } else { LeaseMiss };
    };
    if matches!(release, WorkerLeaseRelease::WithheldUnconfirmedDrain)
        || matches!(stop, WorkerLeaseStop::RenewalError(_))
        || matches!(
            work,
            Some(FounderPollReport {
                stop: FounderPollStop::Failed(_) | FounderPollStop::RunnerStatusUnavailable,
                ..
            })
        )
    {
        return Failed;
    }
    if work
        .as_ref()
        .is_some_and(|report| report.completed_passes > 0)
    {
        // As with the incumbent, release errors after a pass stay observable
        // in the receipt but do not turn completed work into a failed pass.
        Completed
    } else if matches!(release, WorkerLeaseRelease::Attempted(Err(_))) {
        Failed
    } else {
        // In particular, a fresh lease handed back to a wake completed no
        // work and must not clear an earlier failure count.
        LeaseMiss
    }
}
