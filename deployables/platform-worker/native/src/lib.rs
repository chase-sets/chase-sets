// Some compilers count the layout of a pass's nested futures past the default limit of 128.
#![recursion_limit = "256"]

use std::future::Future;

mod founder_generation;
mod founder_poll;
mod founder_poll_runner;
mod founder_worker;

/// The host's registry of shared projection groups. It lives in the library,
/// not in each binary, so the host's test build, its release build and the
/// census tool link one compiled copy: every group instantiates the shared
/// runner's generic code, which dominates the host's compile time.
#[cfg(feature = "discovery-projections")]
#[path = "projections/shared.rs"]
pub mod shared;

/// The host's registry of scheduled jobs, in the library for the same reason.
#[cfg(feature = "discovery-projections")]
#[path = "projections/jobs.rs"]
pub mod jobs;

/// What the retention job deletes from each context.
#[cfg(feature = "discovery-projections")]
#[path = "projections/retention.rs"]
pub mod retention;

/// What the durable job retention job deletes from each context.
#[cfg(feature = "discovery-projections")]
#[path = "projections/durable_jobs.rs"]
pub mod durable_jobs;

/// The jobs that send each context's notifications.
#[cfg(feature = "discovery-projections")]
#[path = "projections/dispatchers.rs"]
pub mod dispatchers;

/// Catalog's import lane, with the batches and requests it sees to before each job.
#[cfg(feature = "discovery-projections")]
#[path = "projections/catalog_imports.rs"]
pub mod catalog_imports;

/// Inventory's import lane, with Marketplace's side of it.
#[cfg(feature = "discovery-projections")]
#[path = "projections/import_batches.rs"]
pub mod import_batches;

/// What each context's realtime outbox no longer keeps.
#[cfg(feature = "discovery-projections")]
#[path = "projections/realtime_outbox.rs"]
pub mod realtime_outbox;

/// What the wake scheduler leaves behind in the control plane.
#[cfg(feature = "discovery-projections")]
#[path = "projections/work_signals.rs"]
pub mod work_signals;

use chase_sets_bounded_context_runtime::{
    ApplicationLease, IdleCheckpointClock, SubscriptionFailureMarker,
    SubscriptionHandlerFailureEvidence,
};
use chase_sets_identity_founders_cohort_worker::{
    FounderClaimSource, FounderClaimTarget, FounderPassError, FounderPassResult, run_claim_pass,
};
use chase_sets_platform_runtime::{
    CheckpointReadyError, CheckpointReadyTransaction, HeldWorkerLease, LeasedRunnerStatus,
    WorkerLeaseRequest, WorkerLeaseSession, WorkerLeaseSessionError, WorkerLeaseStore,
    WorkerLeaseWork, run_worker_lease_session,
};
pub use founder_generation::FounderReplayTargetError;
use founder_generation::GenerationFencedTarget;
use founder_poll::{FounderCheckpointReady, FounderPassDisposition};
pub use founder_poll::{
    FounderPollBoundary, FounderPollDecision, FounderPollReport, FounderPollStop,
    FounderWakeHandoff,
};
pub use founder_poll_runner::{FounderPollLoopExit, FounderPollResult, FounderPollRunner};
pub use founder_worker::{FounderWorker, FounderWorkerSettings, FounderWorkerStartupError};

const FOUNDER_CONTEXT: &str = "identity";
const FOUNDER_PROJECTION: &str = "identity-founders-cohort-projection";
const FOUNDER_REVISION: i32 = 1;

pub const FOUNDER_REPLAY_LEASE_NAME: &str =
    "projection-group:identity.identity-founders-cohort-projection";
const FOUNDER_RUNNER_NAME: &str = FOUNDER_REPLAY_LEASE_NAME
    .split_at("projection-group:".len())
    .1;
const FOUNDER_RUNNER_KIND: &str = "projection-group";

const READ_FOUNDER_GENERATION: &str = r#"SELECT revision.projection_revision,
       generation.active_generation,
       generation.rebuilding_generation,
       generation.state
FROM event_projection_group_revisions AS revision
JOIN event_projection_group_generations AS generation
  USING (target_context_name, projection_name)
WHERE revision.target_context_name = $1
  AND revision.projection_name = $2"#;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FounderReplayGeneration {
    pub projection_revision: i32,
    pub active_generation: i64,
    pub rebuilding_generation: Option<i64>,
    pub state: String,
}

pub trait FounderReplayTarget: FounderClaimTarget {
    /// True only when no target transaction remains open (commit or rollback
    /// confirmed, or the owning connection definitively discarded). A failed
    /// rollback is not proof, and a suspect connection must not be reused.
    fn replay_target_drained(&self) -> bool;

    /// Read the fixed generation query on the same target as the checkpoint
    /// and application operations. In a transaction, execute the lock read
    /// and all later writes on its pinned connection until commit or rollback.
    /// Lock wait and statement failures must not fall back to unlocked reads.
    fn read_founder_generation(
        &mut self,
        statement: &'static str,
        bindings: [&'static str; 2],
    ) -> impl Future<Output = Result<Option<FounderReplayGeneration>, Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderReplayAdmissionError<E> {
    WrongLease,
    LeaseLost,
    ReadGeneration(E),
    IncumbentRecoveryRequired,
}

#[derive(Debug, Eq, PartialEq)]
pub enum FounderReplayError<T, S> {
    Admission(FounderReplayAdmissionError<T>),
    Pass(FounderPassError<FounderReplayTargetError<T>, S>),
    RunnerStatusUnavailable,
}

#[derive(Clone, Copy, Debug)]
pub struct FounderLeaseSettings<'a> {
    pub owner: &'a str,
    pub ttl_ms: u64,
    pub renewal_interval_ms: u64,
}

pub type FounderPollSession<T, S, L> =
    WorkerLeaseSession<FounderPollReport<FounderReplayError<T, S>>, L>;

#[derive(Debug)]
struct AdmittedFounderReplay<'lease> {
    lease: ApplicationLease<'lease>,
    generation: FounderReplayGeneration,
}

async fn admit_founder_replay<'lease, E>(
    held: &'lease HeldWorkerLease,
    monotonic_ms: &impl Fn() -> u64,
    read_generation: impl AsyncFnOnce(
        &'static str,
        [&'static str; 2],
    ) -> Result<Option<FounderReplayGeneration>, E>,
) -> Result<AdmittedFounderReplay<'lease>, FounderReplayAdmissionError<E>> {
    use FounderReplayAdmissionError::{
        IncumbentRecoveryRequired, LeaseLost, ReadGeneration, WrongLease,
    };
    let receipt = held.receipt();
    if receipt.lease_name != FOUNDER_REPLAY_LEASE_NAME {
        return Err(WrongLease);
    }
    if !held.is_active(monotonic_ms()) {
        return Err(LeaseLost);
    }
    let generation = read_generation(
        READ_FOUNDER_GENERATION,
        [FOUNDER_CONTEXT, FOUNDER_PROJECTION],
    )
    .await
    .map_err(ReadGeneration)?;
    if !held.is_active(monotonic_ms()) {
        return Err(LeaseLost);
    }
    match generation {
        Some(generation)
            if generation.projection_revision == FOUNDER_REVISION
                && generation.active_generation > 0
                && generation.rebuilding_generation.is_none()
                && generation.state == "active" =>
        {
            Ok(AdmittedFounderReplay {
                lease: ApplicationLease {
                    owner_id: &receipt.owner_id,
                    fencing_token: receipt.fencing_token,
                },
                generation,
            })
        }
        _ => Err(IncumbentRecoveryRequired),
    }
}

/// One regular Founder replay pass, not a worker launcher. The host holds
/// the incumbent projection-group lease on the shared control plane, and
/// uses the same monotonic clock as acquisition/renewal. Bootstrap, reset
/// and generation cutover still belong to the incumbent.
#[allow(clippy::too_many_arguments)]
pub async fn run_founder_replay<S: FounderClaimSource, D: FounderReplayTarget>(
    target: &mut D,
    source: &S,
    held: &HeldWorkerLease,
    monotonic_ms: impl Fn() -> u64,
    settle_idle_checkpoints: bool,
    clock: &mut IdleCheckpointClock,
    now_ms: impl FnMut() -> i64,
    mut failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
) -> Result<FounderPassResult, FounderReplayError<D::Error, S::Error>> {
    let admission = admit_founder_replay(held, &monotonic_ms, async |statement, bindings| {
        target.read_founder_generation(statement, bindings).await
    })
    .await
    .map_err(FounderReplayError::Admission)?;
    let active = || held.is_active(monotonic_ms());
    let mut fenced = GenerationFencedTarget::new(target, admission.generation, &active);
    run_claim_pass(
        &mut fenced,
        source,
        admission.lease,
        settle_idle_checkpoints,
        clock,
        now_ms,
        &active,
        |failure| match failure {
            FounderReplayTargetError::Target(error) => failure_evidence(error),
            // The replay also asks whether an event that could not begin ran out of
            // time. A refusal by the fence did not: it ends the pass as it is.
            _ => SubscriptionHandlerFailureEvidence {
                marker: SubscriptionFailureMarker::Transient,
                ..SubscriptionHandlerFailureEvidence::new("Founder replay was fenced.")
            },
        },
    )
    .await
    .map_err(FounderReplayError::Pass)
}

/// One Founder polling interval with the incumbent control-plane lease.
/// A host scheduler must reselect this runner after every productive pass.
/// Wake handoff takes precedence over reselection and never releases an
/// undrained pass. Readiness publication uses the host's bounded work-signal
/// capability, never a connection selected from a row or event. This does not
/// install a scheduler or select Rust over TS.
#[allow(clippy::too_many_arguments)]
async fn run_founder_poll_session<
    S: FounderClaimSource,
    D: FounderReplayTarget,
    L: WorkerLeaseStore,
    Timer: Future<Output = ()>,
    R: CheckpointReadyTransaction,
>(
    target: &mut D,
    source: &S,
    store: &L,
    readiness: &mut R,
    wake: &FounderWakeHandoff,
    settings: FounderLeaseSettings<'_>,
    monotonic_ms: impl Fn() -> u64,
    wait_ms: impl Fn(u64) -> Timer,
    shutdown: impl Future<Output = ()>,
    decide: impl FnMut(FounderPollBoundary) -> FounderPollDecision,
    mut publish_status: impl AsyncFnMut(&HeldWorkerLease, u64, LeasedRunnerStatus<'_>) -> bool,
    mut on_readiness_error: impl FnMut(CheckpointReadyError<R::Error>),
    settle_idle_checkpoints: bool,
    clock: &mut IdleCheckpointClock,
    mut now_ms: impl FnMut() -> i64,
    mut failure_evidence: impl for<'e> FnMut(&'e D::Error) -> SubscriptionHandlerFailureEvidence<'e>,
) -> Result<FounderPollSession<D::Error, S::Error, L::Error>, WorkerLeaseSessionError<L::Error>> {
    if !target.replay_target_drained() || !readiness.checkpoint_ready_drained() {
        return Err(WorkerLeaseSessionError::InvalidRequest);
    }
    let Some(_wake_session) = wake.begin(settings.ttl_ms) else {
        return Err(WorkerLeaseSessionError::InvalidRequest);
    };
    let metadata =
        serde_json::Map::from_iter([("runnerKind".to_owned(), FOUNDER_RUNNER_KIND.into())]);
    run_worker_lease_session(
        store,
        WorkerLeaseRequest {
            lease_name: FOUNDER_REPLAY_LEASE_NAME,
            owner_id: settings.owner,
            ttl_ms: settings.ttl_ms,
            metadata: Some(metadata),
        },
        settings.renewal_interval_ms,
        &monotonic_ms,
        wait_ms,
        shutdown,
        async |held| {
            let report =
                founder_poll::poll_passes(held, wake, &monotonic_ms, decide, async |held| {
                    use FounderPassDisposition::{
                        ReadinessUnconfirmed, Ready, StatusUnavailable, TargetUnconfirmed,
                    };
                    use LeasedRunnerStatus::{Completed, Failed, Starting};
                    let active = || held.is_active(monotonic_ms());
                    if !publish_status(held, monotonic_ms(), Starting).await && active() {
                        publish_status(
                            held,
                            monotonic_ms(),
                            Failed {
                                message: "Could not publish Founder runner status.",
                            },
                        )
                        .await;
                        return (Err(FounderReplayError::RunnerStatusUnavailable), Ready);
                    }
                    // A status write submitted before shutdown is drained, but
                    // replay admission rechecks the lease before any new IO.
                    let result = run_founder_replay(
                        target,
                        source,
                        held,
                        &monotonic_ms,
                        settle_idle_checkpoints,
                        clock,
                        &mut now_ms,
                        &mut failure_evidence,
                    )
                    .await;
                    if let Ok(pass) = &result
                        && target.replay_target_drained()
                        && active()
                        && let Some(ready) = FounderCheckpointReady::from_pass(pass, &active)
                    {
                        // Like the incumbent polling runner, a work-signal error
                        // cannot fail or replay an already-committed pass.
                        if let Err(error) = ready.publish(readiness, &mut now_ms).await {
                            on_readiness_error(error);
                        }
                    }
                    let disposition = if !target.replay_target_drained() {
                        TargetUnconfirmed
                    } else if !readiness.checkpoint_ready_drained() {
                        ReadinessUnconfirmed
                    } else {
                        Ready
                    };
                    if !matches!(disposition, Ready) || !active() {
                        return (result, disposition);
                    }
                    let status = match &result {
                        Ok(FounderPassResult::Idle(_)) => Completed { processed: 0 },
                        Ok(FounderPassResult::Applied(page)) => Completed {
                            processed: page.processed,
                        },
                        // Driver errors can contain server details. The poll
                        // report keeps the typed failure; the row gets safe text.
                        Err(_) => Failed {
                            message: "Founder replay pass failed.",
                        },
                    };
                    if !publish_status(held, monotonic_ms(), status).await
                        && result.is_ok()
                        && active()
                    {
                        publish_status(
                            held,
                            monotonic_ms(),
                            Failed {
                                message: "Could not publish Founder runner status.",
                            },
                        )
                        .await;
                        return (result, StatusUnavailable);
                    }
                    (result, disposition)
                })
                .await;
            if target.replay_target_drained() && readiness.checkpoint_ready_drained() {
                WorkerLeaseWork::Drained(report)
            } else {
                WorkerLeaseWork::DrainUnconfirmed(report)
            }
        },
    )
    .await
}

#[cfg(test)]
mod tests {
    mod replay;

    use std::{
        cell::Cell,
        pin::pin,
        task::{Context, Poll, Waker},
    };

    use chase_sets_platform_runtime::{WorkerLeaseRequest, WorkerLeaseRow};

    use super::*;

    fn ready<T>(future: impl Future<Output = T>) -> T {
        match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("unexpected pending test operation"),
        }
    }

    async fn acquire(name: &str) -> HeldWorkerLease {
        HeldWorkerLease::acquire(
            WorkerLeaseRequest {
                lease_name: name,
                owner_id: "worker-a",
                ttl_ms: 10,
                metadata: None,
            },
            || 20,
            async |_, [name, owner, _], _| {
                Ok::<_, ()>(Some(WorkerLeaseRow {
                    lease_name: name.to_owned(),
                    owner_id: owner.to_owned(),
                    fencing_token: 9_007_199_254_740_993,
                    expires_at_ms: 173,
                }))
            },
        )
        .await
        .unwrap()
        .unwrap()
    }

    fn active_generation() -> FounderReplayGeneration {
        FounderReplayGeneration {
            projection_revision: 1,
            active_generation: 3,
            rebuilding_generation: None,
            state: "active".to_owned(),
        }
    }

    #[test]
    fn matches_identity_manifest_and_passes_the_original_lease_identity() {
        let manifest: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../bounded-contexts/identity/context.json"
        ))
        .unwrap();
        let projection = manifest["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .find(|record| record["projectionName"] == FOUNDER_PROJECTION)
            .unwrap();
        assert_eq!(
            projection
                .get("projectionRevision")
                .map_or(1, |value| value.as_i64().unwrap()),
            i64::from(FOUNDER_REVISION),
        );
        assert_eq!(projection["resetStrategy"], "truncate-owned-tables");
        assert_eq!(
            projection["sourceContextNames"],
            serde_json::json!(["identity"])
        );
        assert_eq!(
            FOUNDER_REPLAY_LEASE_NAME,
            format!("projection-group:{FOUNDER_CONTEXT}.{FOUNDER_PROJECTION}")
        );

        let held = ready(acquire(FOUNDER_REPLAY_LEASE_NAME));
        let application = ready(admit_founder_replay(
            &held,
            &|| 29,
            async |sql, bindings| {
                assert_eq!(sql, READ_FOUNDER_GENERATION);
                assert_eq!(
                    bindings,
                    ["identity", "identity-founders-cohort-projection"]
                );
                Ok::<_, ()>(Some(active_generation()))
            },
        ))
        .unwrap();
        assert_eq!(application.lease.owner_id, "worker-a");
        assert_eq!(application.lease.fencing_token, 9_007_199_254_740_993);
        assert_eq!(application.generation.active_generation, 3);
    }

    #[test]
    fn refused_before_read_when_wrong_group_stopped_or_expired() {
        use FounderReplayAdmissionError::{LeaseLost, WrongLease};
        let wrong = ready(acquire("projection-group:identity.other"));
        let stopped = ready(acquire(FOUNDER_REPLAY_LEASE_NAME));
        stopped.stop();
        let expired = ready(acquire(FOUNDER_REPLAY_LEASE_NAME));
        for (held, date, expected) in [
            (wrong, 29, WrongLease),
            (stopped, 29, LeaseLost),
            (expired, 30, LeaseLost),
        ] {
            let error: FounderReplayAdmissionError<()> =
                ready(admit_founder_replay(&held, &|| date, async |_, _| {
                    panic!("a refused lease cannot read the projection generation")
                }))
                .unwrap_err();
            assert_eq!(error, expected);
        }
    }

    #[test]
    fn does_not_turn_missing_stale_or_rebuilding_state_into_permission() {
        use FounderReplayAdmissionError::{IncumbentRecoveryRequired, ReadGeneration};
        let held = ready(acquire(FOUNDER_REPLAY_LEASE_NAME));
        for generation in [
            None,
            Some(FounderReplayGeneration {
                projection_revision: 2,
                ..active_generation()
            }),
            Some(FounderReplayGeneration {
                active_generation: 0,
                ..active_generation()
            }),
            Some(FounderReplayGeneration {
                rebuilding_generation: Some(4),
                ..active_generation()
            }),
            Some(FounderReplayGeneration {
                state: "rebuilding".to_owned(),
                ..active_generation()
            }),
            Some(FounderReplayGeneration {
                state: "failed".to_owned(),
                ..active_generation()
            }),
        ] {
            let error = ready(admit_founder_replay(&held, &|| 29, async |_, _| {
                Ok::<_, ()>(generation)
            }))
            .unwrap_err();
            assert_eq!(error, IncumbentRecoveryRequired);
        }
        let error = ready(admit_founder_replay(&held, &|| 29, async |_, _| {
            Err("database error")
        }))
        .unwrap_err();
        assert_eq!(error, ReadGeneration("database error"));
    }

    #[test]
    fn an_active_generation_reply_after_expiry_does_not_admit_replay() {
        let held = ready(acquire(FOUNDER_REPLAY_LEASE_NAME));
        let clock = Cell::new(29);
        let error = ready(admit_founder_replay(
            &held,
            &|| clock.get(),
            async |_, _| {
                clock.set(30);
                Ok::<_, ()>(Some(active_generation()))
            },
        ))
        .unwrap_err();
        assert_eq!(error, FounderReplayAdmissionError::LeaseLost);
        assert!(!held.is_active(29));
    }
}
