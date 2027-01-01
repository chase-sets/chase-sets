//! The wake relay of a worker without Node. One worker at a time, by the lease of the TypeScript relay,
//! listens for the commits of each source and has the schedule look at once instead of within the
//! second. It stores no wakes, and nothing depends on it: what it does not hear of, the schedule finds
//! with its next look. It keeps the relay's cursors, from which a TypeScript worker would go on.
use crate::{
    join_all,
    leased::{Pace, rest},
    telemetry,
};
use chase_sets_platform_runtime::{
    WorkerLeaseRequest, WorkerLeaseRow, WorkerLeaseSession, WorkerLeaseStore, WorkerLeaseWork,
    run_worker_lease_session,
};
use chase_sets_projection_schedule::{Failure, postgres::wakes::Commit};
use serde_json::{Map, json};
use std::{
    cell::Cell,
    future::{Future, pending},
    time::Duration,
};
use tokio::{
    sync::watch,
    time::{Instant, sleep, sleep_until},
};

const LEASE: &str = "projection-wake-relay:active";
/// Between two moves of the cursors. A TypeScript worker that follows reads what came since.
const KEEPING: Duration = Duration::from_secs(60);
/// When a source is asked again that had an append under way.
const UNSETTLED: Duration = Duration::from_secs(5);
/// How often it is asked whether the lease is still this worker's, which its renewals find out.
const HOLDING: Duration = Duration::from_secs(1);
/// A listener that ended is begun again after this, then after twice as long each time.
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LONGEST_RETRY: Duration = Duration::from_secs(60);

/// What the relay does with the databases.
pub trait Sources {
    /// Calls `heard` whenever something may have been committed, until it can listen no more, with what
    /// was said of those commits.
    fn listen(&self, url: &str, heard: &dyn Fn(&[Commit])) -> impl Future<Output = Failure>;
    /// Where the source ends, if every append has settled now.
    fn end(&self, source: &str) -> impl Future<Output = Result<Option<i64>, Failure>>;
    fn keep(
        &self,
        lease: &WorkerLeaseRow,
        source: &str,
        position: i64,
    ) -> impl Future<Output = Result<bool, Failure>>;
}

/// A context whose events the TypeScript relay reads too, and the address past its pooler at which
/// its commits are told, if there is one.
pub struct Source<'a> {
    pub name: &'a str,
    pub listener: Option<&'a str>,
}

pub struct Relay<'a, L, D> {
    pub leases: &'a L,
    pub databases: &'a D,
    pub owner: &'a str,
    pub pace: Pace,
    /// How long to wait while another worker has the lease.
    pub standby: Duration,
    /// How long after a failure, and at most after many.
    pub backoff: [Duration; 2],
    pub sources: Vec<Source<'a>>,
}

impl<L: WorkerLeaseStore<Error = Failure>, D: Sources> Relay<'_, L, D> {
    /// Ends after `stopping`. `look` is told each source in which something may be new, and what was
    /// said of it.
    pub async fn serve(&self, stopping: watch::Receiver<bool>, look: impl Fn(&str, &[Commit])) {
        if self.sources.is_empty() {
            return;
        }
        let names: Vec<&str> = self.sources.iter().map(|source| source.name).collect();
        let began = Instant::now();
        let now = || u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut failures = 0;
        while !*stopping.borrow() {
            let session = run_worker_lease_session(
                self.leases,
                WorkerLeaseRequest {
                    lease_name: LEASE,
                    owner_id: self.owner,
                    ttl_ms: self.pace.ttl_ms,
                    metadata: Some(Map::from_iter([
                        ("kind".into(), "projection-wake-relay".into()),
                        ("sourceContextNames".into(), json!(names)),
                    ])),
                },
                self.pace.renew_ms,
                now,
                |ms| sleep(Duration::from_millis(ms)),
                pending(),
                async |lease| {
                    let over = async {
                        while !*stopping.borrow() && lease.is_active(now()) {
                            rest(HOLDING, &stopping).await;
                        }
                    };
                    tokio::select! {
                        () = over => {}
                        () = self.listen(&look) => {}
                        () = self.keep(lease.receipt()) => {}
                    }
                    WorkerLeaseWork::Drained(())
                },
            )
            .await;
            let pause = match session {
                Ok(WorkerLeaseSession::Contended) => {
                    failures = 0;
                    self.standby
                }
                Ok(_) => {
                    failures = 0;
                    self.backoff[0]
                }
                Err(_) => {
                    failures += 1;
                    doubled(self.backoff, failures - 1)
                }
            };
            rest(pause, &stopping).await;
        }
    }

    /// Goes on for as long as it is asked.
    async fn listen(&self, look: &impl Fn(&str, &[Commit])) {
        let sources = self.sources.iter();
        let listening = sources.filter_map(|source| {
            let url = source.listener?;
            let listening: std::pin::Pin<Box<dyn Future<Output = ()> + '_>> =
                Box::pin(async move {
                    let mut failures = 0;
                    loop {
                        let has_listened = Cell::new(false);
                        let heard = |commits: &[Commit]| {
                            has_listened.set(true);
                            look(source.name, commits);
                        };
                        let failure = self.databases.listen(url, &heard).await;
                        telemetry::unheard(source.name, failure.cause);
                        failures = if has_listened.get() { 0 } else { failures + 1 };
                        sleep(doubled([FIRST_RETRY, LONGEST_RETRY], failures)).await;
                    }
                });
            Some(listening)
        });
        join_all(listening.collect()).await;
        pending().await
    }

    /// Moves the cursors on until the lease is another worker's.
    async fn keep(&self, lease: &WorkerLeaseRow) {
        let mut kept = vec![(0, Instant::now()); self.sources.len()];
        loop {
            for (source, (kept, due)) in self.sources.iter().zip(&mut kept) {
                if *due > Instant::now() {
                    continue;
                }
                *due = Instant::now() + KEEPING;
                let moved = async {
                    let Some(end) = self.databases.end(source.name).await? else {
                        *due = Instant::now() + UNSETTLED;
                        return Ok(true);
                    };
                    if end <= *kept {
                        return Ok(true);
                    }
                    let is_held = self.databases.keep(lease, source.name, end).await?;
                    *kept = end;
                    Ok::<_, Failure>(is_held)
                };
                match moved.await {
                    Ok(true) => {}
                    Ok(false) => return,
                    // The next round tries again.
                    Err(failure) => telemetry::unkept_cursor(source.name, failure.cause),
                }
            }
            let next = kept.iter().map(|(_, due)| *due).min();
            sleep_until(next.unwrap_or_else(|| Instant::now() + KEEPING)).await;
        }
    }
}

fn doubled([first, longest]: [Duration; 2], times: u32) -> Duration {
    (first * 2_u32.pow(times.min(10))).min(longest.max(first))
}

#[cfg(test)]
#[path = "relay_tests.rs"]
mod tests;
