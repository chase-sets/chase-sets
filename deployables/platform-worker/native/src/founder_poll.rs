use std::{
    cell::{Cell, RefCell},
    future::poll_fn,
    task::Poll,
};

use chase_sets_identity_founders_cohort_worker::{CHECKPOINT_KEY, FounderPassResult};
use chase_sets_platform_runtime::{
    CheckpointReadyError, CheckpointReadyRow, CheckpointReadyTransaction, HeldWorkerLease,
    PollCheckpoint, ProjectionPollPresence, ProjectionWakeDemand, ProjectionWakeHandoffs,
    WakeAcquireAction, WakeHandoffRequest, record_poll_checkpoint_ready,
};

use crate::{FOUNDER_CONTEXT, FOUNDER_PROJECTION, FOUNDER_RUNNER_NAME};

/// Wake state for the one Founder poll runner. Share it between the poll loop
/// and its wake consumer; wake deadlines and lease time use the same monotonic
/// clock. The scheduler checks the park before selecting a new poll.
pub struct FounderWakeHandoff {
    state: RefCell<ProjectionWakeHandoffs<'static>>,
    lease_ttl_ms: u64,
    session_active: Cell<bool>,
}

impl FounderWakeHandoff {
    pub fn new(lease_ttl_ms: u64) -> Self {
        Self {
            state: RefCell::new(ProjectionWakeHandoffs::new([Self::runner()], lease_ttl_ms)),
            lease_ttl_ms,
            session_active: Cell::new(false),
        }
    }

    pub fn request(
        &self,
        demand: ProjectionWakeDemand<'_>,
        expires_at_ms: u64,
        now_ms: u64,
    ) -> WakeHandoffRequest {
        self.state.borrow_mut().request(
            Self::runner(),
            demand,
            expires_at_ms,
            now_ms,
            if self.session_active.get() {
                ProjectionPollPresence::Active
            } else {
                ProjectionPollPresence::NoReleasableHolder
            },
        )
    }

    pub fn complete(&self, demand: ProjectionWakeDemand<'_>, now_ms: u64) -> bool {
        self.state
            .borrow_mut()
            .complete(Self::runner(), demand, now_ms)
    }

    pub fn blocks_new_acquisition(&self, now_ms: u64) -> bool {
        self.state
            .borrow_mut()
            .blocks_new_acquisition(Self::runner(), now_ms, false)
    }

    pub(crate) fn begin(&self, lease_ttl_ms: u64) -> Option<FounderWakeSession<'_>> {
        if self.lease_ttl_ms != lease_ttl_ms || self.session_active.replace(true) {
            return None;
        }
        Some(FounderWakeSession(self))
    }

    fn runner() -> &'static str {
        FOUNDER_RUNNER_NAME
    }

    fn after_acquire(&self, now_ms: u64) -> WakeAcquireAction {
        self.state
            .borrow_mut()
            .after_acquire(Self::runner(), now_ms, true)
    }

    fn yield_after_pass(&self, now_ms: u64, processed: u64) -> bool {
        let mut state = self.state.borrow_mut();
        state.should_yield(Self::runner(), now_ms)
            && state
                .finish_pass(Self::runner(), now_ms, processed, || false)
                .release_lease
    }
}

pub(crate) struct FounderWakeSession<'a>(&'a FounderWakeHandoff);

impl Drop for FounderWakeSession<'_> {
    fn drop(&mut self) {
        let handoff = self.0;
        handoff
            .state
            .borrow_mut()
            .finish_without_success(FounderWakeHandoff::runner());
        handoff.session_active.set(false);
    }
}

/// The polling path requests the same fixed checkpoint readiness as the TS
/// worker. The host supplies the existing work-signal store and its lifetime.
#[derive(Clone, Copy)]
pub(crate) struct FounderCheckpointReady<'lease> {
    position: i64,
    lease_active: &'lease dyn Fn() -> bool,
}

impl<'lease> FounderCheckpointReady<'lease> {
    pub const fn checkpoint_key(self) -> &'static str {
        CHECKPOINT_KEY
    }

    pub const fn source_context(self) -> &'static str {
        FOUNDER_CONTEXT
    }

    pub const fn target_context(self) -> &'static str {
        FOUNDER_CONTEXT
    }

    pub const fn projection_name(self) -> &'static str {
        FOUNDER_PROJECTION
    }

    pub const fn ready_position(self) -> i64 {
        self.position
    }

    /// Run only on the host's existing bounded work-signal transaction.
    pub async fn publish<D: CheckpointReadyTransaction>(
        self,
        db: &mut D,
        now_ms: impl FnMut() -> i64,
    ) -> Result<CheckpointReadyRow, CheckpointReadyError<D::Error>> {
        record_poll_checkpoint_ready(
            db,
            PollCheckpoint {
                key: self.checkpoint_key(),
                source: self.source_context(),
                target: self.target_context(),
                projection: self.projection_name(),
                position: self.ready_position(),
            },
            now_ms,
            self.lease_active,
        )
        .await
    }

    pub(crate) fn from_pass(
        pass: &FounderPassResult,
        lease_active: &'lease dyn Fn() -> bool,
    ) -> Option<Self> {
        let FounderPassResult::Applied(page) = pass else {
            return None;
        };
        // Match the incumbent's logical cursor: a short page may certify an
        // irrelevant tail through the original gap-safe head without writing
        // that exact tail position to the checkpoint row.
        (page.processed > 0 && page.last_global_position > page.checkpoint_before_pass).then_some(
            Self {
                position: page.last_global_position,
                lease_active,
            },
        )
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FounderPollBoundary {
    Acquired,
    Productive { processed: u64 },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FounderPollDecision {
    Run,
    Yield,
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderPollStop<E> {
    Idle,
    Yielded,
    WakeHandoff,
    LeaseClosed,
    TargetDrainUnconfirmed,
    ReadinessDrainUnconfirmed,
    RunnerStatusUnavailable,
    Failed(E),
}

#[derive(Debug, Eq, PartialEq)]
pub struct FounderPollReport<E> {
    pub completed_passes: u64,
    pub processed: u64,
    pub last_completed: Option<FounderPassResult>,
    pub stop: FounderPollStop<E>,
}

pub(crate) async fn poll_passes<E>(
    lease: &HeldWorkerLease,
    wake: &FounderWakeHandoff,
    monotonic_ms: impl Fn() -> u64,
    mut decide: impl FnMut(FounderPollBoundary) -> FounderPollDecision,
    mut run_pass: impl AsyncFnMut(
        &HeldWorkerLease,
    ) -> (Result<FounderPassResult, E>, FounderPassDisposition),
) -> FounderPollReport<E> {
    let mut completed_passes = 0u64;
    let mut processed = 0u64;
    let mut last_completed = None;
    let mut boundary = FounderPollBoundary::Acquired;
    let stop = loop {
        let now_ms = monotonic_ms();
        if !lease.is_active(now_ms) {
            break FounderPollStop::LeaseClosed;
        }
        let yield_to_wake = match boundary {
            FounderPollBoundary::Acquired => {
                wake.after_acquire(now_ms) == WakeAcquireAction::ReleaseFreshLease
            }
            FounderPollBoundary::Productive { processed } => {
                // A wake can arrive after the successful pass, during the
                // cooperative yield just before the next selection.
                wake.yield_after_pass(now_ms, processed)
            }
        };
        if yield_to_wake {
            break FounderPollStop::WakeHandoff;
        }
        if decide(boundary) == FounderPollDecision::Yield {
            break FounderPollStop::Yielded;
        }
        let (pass, disposition) = run_pass(lease).await;
        match pass {
            Ok(pass) => {
                let count = match &pass {
                    FounderPassResult::Idle(_) => 0,
                    FounderPassResult::Applied(page) => page.processed,
                };
                completed_passes = completed_passes.saturating_add(1);
                processed = processed.saturating_add(count);
                last_completed = Some(pass);
                match disposition {
                    FounderPassDisposition::Ready => {}
                    FounderPassDisposition::TargetUnconfirmed => {
                        break FounderPollStop::TargetDrainUnconfirmed;
                    }
                    FounderPassDisposition::ReadinessUnconfirmed => {
                        break FounderPollStop::ReadinessDrainUnconfirmed;
                    }
                    FounderPassDisposition::StatusUnavailable => {
                        break FounderPollStop::RunnerStatusUnavailable;
                    }
                }
                let now_ms = monotonic_ms();
                if lease.is_active(now_ms) && wake.yield_after_pass(now_ms, count) {
                    break FounderPollStop::WakeHandoff;
                }
                if count == 0 {
                    break FounderPollStop::Idle;
                }
                boundary = FounderPollBoundary::Productive { processed: count };
            }
            Err(error) => break FounderPollStop::Failed(error),
        }
        // A pass can finish synchronously. Give renewal/shutdown and a newly
        // arriving wake a turn before asking the scheduler about another pass.
        let mut yielded = false;
        poll_fn(|cx| {
            if yielded {
                Poll::Ready(())
            } else {
                yielded = true;
                cx.waker().wake_by_ref();
                Poll::Pending
            }
        })
        .await;
    };
    FounderPollReport {
        completed_passes,
        processed,
        last_completed,
        stop,
    }
}

pub(crate) enum FounderPassDisposition {
    Ready,
    TargetUnconfirmed,
    ReadinessUnconfirmed,
    StatusUnavailable,
}

#[cfg(test)]
#[path = "founder_poll_tests.rs"]
mod tests;
