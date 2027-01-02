//! The worker's row among the heartbeats. Others see by it that this worker lives, and which event
//! types it can read: a new one is written only once every live worker names it.

use crate::{Board, Worker};
use chase_sets_platform_runtime::WorkerHeartbeat;
use chase_sets_projection_schedule::Failure;
use std::time::Duration;
use tokio::time::{Instant, MissedTickBehavior, interval_at};

const AT_LEAST: Duration = Duration::from_secs(5);

/// Who the row is of.
#[derive(Debug, Clone, Copy)]
pub struct Identity<'a> {
    pub worker_id: &'a str,
    pub worker_kind: &'a str,
}

/// How long after one heartbeat the next is due: three within a lease.
pub fn every(lease: Duration) -> Duration {
    (lease / 3).max(AT_LEAST)
}

/// The first one goes before any work: until it is there, nobody counts on this worker.
pub async fn beat(
    board: &impl Board,
    who: Identity<'_>,
    worker: &impl Worker,
) -> Result<(), Failure> {
    WorkerHeartbeat::new(who.worker_id, who.worker_kind, worker.heartbeat())
        .record(async |sql, of| board.beat(sql, of).await)
        .await
}

/// Renews it until `stop`, one at a time: a slow one delays the next. One that failed is told and the
/// next is due as usual. One under way when `stop` comes ends first, so none follows the worker's end.
pub async fn keep(
    board: &impl Board,
    who: Identity<'_>,
    worker: &impl Worker,
    every: Duration,
    stop: impl Future<Output = ()>,
    failed: impl Fn(Failure),
) {
    let mut stop = std::pin::pin!(stop);
    let mut due = interval_at(Instant::now() + every, every);
    due.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            biased;
            () = &mut stop => return,
            _ = due.tick() => {}
        }
        if let Err(failure) = beat(board, who, worker).await {
            failed(failure);
        }
    }
}
