//! A runner that one worker at a time is: under its lease it looks for work, says on the status page
//! what came of it, and rests, as the TypeScript worker's loop has it.
use crate::wait_stop;
use chase_sets_platform_runtime::{
    DEFAULT_RUNNER_STATUS_HEARTBEAT_MS, HeldWorkerLease, LeasedRunnerStatus, RunnerStatusBindings,
    WorkerLeaseRequest, WorkerLeaseStore, WorkerLeaseWork, WorkerRunnerStatus,
    run_worker_lease_session,
};
use chase_sets_projection_schedule::{Failure, postgres::Control};
use serde_json::Map;
use std::{
    future::{Future, pending},
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, sleep},
};

/// One that failed is left alone for five looks, then twice as long each time.
const FIRST_BACKOFF: u32 = 5;
const LONGEST_BACKOFF: Duration = Duration::from_secs(30);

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
    fn record(
        &self,
        sql: &'static str,
        status: RunnerStatusBindings<'_>,
    ) -> impl Future<Output = Result<u64, Failure>>;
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

/// What a look came to: how much was done and how long to rest then, or why it failed.
pub type Looked = Result<(u64, Duration), String>;

/// Who the runners are of, and how they run.
pub struct Leased<'a, B> {
    pub board: &'a B,
    pub owner: &'a str,
    pub pace: Pace,
}

impl<B: Board> Leased<'_, B> {
    /// Ends after `stopping`, once the look under way has ended. A look that takes long can ask whether
    /// it may go on: not once the worker stops or the lease is lost.
    pub async fn serve(
        &self,
        name: &str,
        stopping: watch::Receiver<bool>,
        look: impl AsyncFn(&dyn Fn() -> bool) -> Looked,
    ) {
        let lease = format!("job:{name}");
        let began = Instant::now();
        let now = || u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut status =
            WorkerRunnerStatus::new(name, "job", &lease, DEFAULT_RUNNER_STATUS_HEARTBEAT_MS);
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
                async |lease| {
                    let held = Held { lease, now: &now };
                    self.held(&held, &mut status, &stopping, &look).await;
                    WorkerLeaseWork::Drained(())
                },
            )
            .await;
            rest(self.pace.poll, &stopping).await;
        }
    }

    /// Looks for work for as long as the lease holds.
    async fn held(
        &self,
        held: &Held<'_>,
        status: &mut WorkerRunnerStatus<'_>,
        stopping: &watch::Receiver<bool>,
        look: &impl AsyncFn(&dyn Fn() -> bool) -> Looked,
    ) {
        use LeasedRunnerStatus::{Completed, Failed, Starting};
        let mut failures = 0;
        let goes_on = || !*stopping.borrow() && held.is_active();
        while goes_on() {
            // A line that cannot be written keeps nobody from the work.
            let _ = self.publish(held, status, Starting).await;
            let looked = look(&goes_on).await;
            let pause = match &looked {
                Ok((processed, pause)) => {
                    failures = 0;
                    let processed = *processed;
                    let _ = self.publish(held, status, Completed { processed }).await;
                    *pause
                }
                // What a stopping worker gives back is no error of the runner.
                Err(_) if *stopping.borrow() => return,
                Err(message) => {
                    failures += 1;
                    let _ = self.publish(held, status, Failed { message }).await;
                    backoff(self.pace.poll * FIRST_BACKOFF, failures - 1)
                }
            };
            let until = Instant::now() + pause;
            while goes_on() && Instant::now() < until {
                let step = Duration::from_millis(self.pace.renew_ms);
                rest(step.min(until - Instant::now()), stopping).await;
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
    now: &'a dyn Fn() -> u64,
}

impl Held<'_> {
    fn is_active(&self) -> bool {
        self.lease.is_active((self.now)())
    }
}

pub async fn rest(time: Duration, stopping: &watch::Receiver<bool>) {
    tokio::select! {
        () = sleep(time) => {}
        () = wait_stop(stopping.clone()) => {}
    }
}

/// Twice as long each time, up to a limit that a longer first wait exceeds.
fn backoff(first: Duration, times: u32) -> Duration {
    (first * 2_u32.pow(times.min(10))).min(LONGEST_BACKOFF.max(first))
}
