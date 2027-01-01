//! The runners that work off what an operator asked for, under the names, the leases and the lines
//! on the status page that the TypeScript worker's have: one worker at a time is each of them.
#![cfg_attr(
    not(test),
    expect(dead_code, reason = "The binary without Node is not built yet.")
)]

use crate::wait_stop;
use chase_sets_platform_runtime::{
    DEFAULT_RUNNER_STATUS_HEARTBEAT_MS, HeldWorkerLease, LeasedRunnerStatus, RunnerStatusBindings,
    WorkerLeaseRequest, WorkerLeaseStore, WorkerLeaseWork, WorkerRunnerStatus,
    run_worker_lease_session,
};
use chase_sets_projection_schedule::{
    Failure,
    operations::{Groups, Limits, Store, Worked, work},
    postgres::Control,
};
use serde_json::Map;
use std::{
    future::{Future, pending},
    pin::Pin,
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, sleep},
};

/// One that failed is left alone for five looks, then twice as long each time.
const FIRST_BACKOFF: u32 = 5;
const LONGEST_BACKOFF: Duration = Duration::from_secs(30);
const UNREAD: &str = "The operations could not be read.";

/// How often to look, and how long a lease lasts without a renewal.
#[derive(Clone, Copy)]
pub struct Pace {
    pub poll: Duration,
    pub ttl_ms: u64,
    pub renew_ms: u64,
}

/// The leases and the status rows.
pub trait Board {
    type Leases: WorkerLeaseStore<Error = Failure>;
    fn leases(&self) -> &Self::Leases;
    async fn record(
        &self,
        sql: &'static str,
        status: RunnerStatusBindings<'_>,
    ) -> Result<u64, Failure>;
}

impl Board for Control<'_> {
    type Leases = Self;

    fn leases(&self) -> &Self {
        self
    }

    async fn record(
        &self,
        sql: &'static str,
        status: RunnerStatusBindings<'_>,
    ) -> Result<u64, Failure> {
        self.record_status(sql, status).await
    }
}

/// What the runners use, and how.
pub struct Runners<'a, B, S, G> {
    pub board: &'a B,
    pub store: &'a S,
    pub groups: &'a G,
    pub owner: &'a str,
    pub limits: Limits,
    pub pace: Pace,
}

type Runner<'a> = Pin<Box<dyn Future<Output = ()> + 'a>>;

impl<B: Board, S: Store, G: Groups> Runners<'_, B, S, G> {
    /// Ends after `stopping`, once the operations under way have been given back. `told`: what came
    /// of each one, with the runner's name.
    pub async fn serve(
        &self,
        count: usize,
        stopping: watch::Receiver<bool>,
        told: &dyn Fn(&str, &Worked),
    ) {
        let mut runners: Vec<Runner<'_>> = (1..=count.max(1))
            .map(|at| -> Runner<'_> {
                let name = match at {
                    1 => "projection-operations".to_owned(),
                    _ => format!("projection-operations-{at}"),
                };
                Box::pin(self.runner(name, stopping.clone(), told))
            })
            .collect();
        while !runners.is_empty() {
            crate::schedule::one_ends(&mut runners).await;
        }
    }

    async fn runner(
        &self,
        name: String,
        stopping: watch::Receiver<bool>,
        told: &dyn Fn(&str, &Worked),
    ) {
        let lease = format!("job:{name}");
        let began = Instant::now();
        let now = || u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut status =
            WorkerRunnerStatus::new(&name, "job", &lease, DEFAULT_RUNNER_STATUS_HEARTBEAT_MS);
        while !*stopping.borrow() {
            // Another worker may have it, or the control plane may not answer. Either way it is
            // asked for again.
            let _ = run_worker_lease_session(
                self.board.leases(),
                WorkerLeaseRequest {
                    lease_name: &lease,
                    owner_id: self.owner,
                    ttl_ms: self.pace.ttl_ms,
                    metadata: Some(Map::from_iter([("runnerKind".into(), "job".into())])),
                },
                self.pace.renew_ms,
                now,
                |ms| sleep(Duration::from_millis(ms)),
                pending(),
                async |held| {
                    let held = Held {
                        lease: held,
                        name: &name,
                        now: &now,
                    };
                    self.held(&held, &mut status, &stopping, told).await;
                    WorkerLeaseWork::Drained(())
                },
            )
            .await;
            rest(self.pace.poll, &stopping).await;
        }
    }

    /// Looks for work for as long as the lease holds.
    async fn held<'s>(
        &self,
        held: &Held<'_>,
        status: &mut WorkerRunnerStatus<'s>,
        stopping: &watch::Receiver<bool>,
        told: &dyn Fn(&str, &Worked),
    ) {
        use LeasedRunnerStatus::{Completed, Failed, Starting};
        let mut failures = 0;
        while !*stopping.borrow() && held.lease.is_active((held.now)()) {
            // A line that cannot be written keeps nobody from the work.
            let _ = self.publish(held, status, Starting).await;
            let stop = wait_stop(stopping.clone());
            // The operation has a claim of its own, which decides if this lease is lost meanwhile.
            let worked = work(self.store, self.groups, &self.limits, stop).await;
            let pause = match &worked {
                Ok(Worked::Nothing) => Some(self.pace.poll),
                Ok(Worked::Succeeded | Worked::Cancelled) => None,
                Ok(Worked::Failed { .. }) | Err(_) => {
                    failures += 1;
                    Some(backoff(self.pace.poll * FIRST_BACKOFF, failures - 1))
                }
            };
            if let Ok(worked) = &worked
                && *worked != Worked::Nothing
            {
                told(held.name, worked);
            }
            let line = match &worked {
                Ok(Worked::Nothing) => Completed { processed: 0 },
                Ok(Worked::Succeeded | Worked::Cancelled) => Completed { processed: 1 },
                // What a stopping worker gives back is no error of the runner.
                _ if *stopping.borrow() => return,
                Ok(Worked::Failed { words, .. }) => Failed { message: words },
                Err(_) => Failed { message: UNREAD },
            };
            if let Completed { .. } = line {
                failures = 0;
            }
            let _ = self.publish(held, status, line).await;
            if let Some(pause) = pause {
                rest(pause, stopping).await;
            }
        }
    }

    async fn publish(
        &self,
        held: &Held<'_>,
        status: &mut WorkerRunnerStatus<'_>,
        line: LeasedRunnerStatus<'_>,
    ) -> Result<(), ()> {
        let record = async |sql, row: RunnerStatusBindings<'_>| self.board.record(sql, row).await;
        let published = status.publish(held.lease, held.now, line, record).await;
        published.map(drop).map_err(drop)
    }
}

struct Held<'a> {
    lease: &'a HeldWorkerLease,
    name: &'a str,
    now: &'a dyn Fn() -> u64,
}

async fn rest(time: Duration, stopping: &watch::Receiver<bool>) {
    tokio::select! {
        () = sleep(time) => {}
        () = wait_stop(stopping.clone()) => {}
    }
}

/// Twice as long each time, up to a limit that a longer first wait exceeds.
fn backoff(first: Duration, times: u32) -> Duration {
    (first * 2_u32.pow(times.min(10))).min(LONGEST_BACKOFF.max(first))
}

#[cfg(test)]
#[path = "operator_runs_tests.rs"]
mod tests;
