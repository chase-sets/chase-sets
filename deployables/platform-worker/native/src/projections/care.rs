//! What a worker looks after beside its groups and jobs: the tables that every context's projections
//! share, and how long refunds wait and how late its timed jobs are, which alerts read.
use crate::{
    leased::{Board, Leased, Looked, rest},
    wait_stop,
};
use chase_sets_observability::KeyValue;
use chase_sets_projection_schedule::{Cause, Failure, postgres::upkeep::Upkeep};
use std::{
    sync::{Arc, Mutex, PoisonError},
    time::{Duration, Instant},
};
use tokio::sync::watch;

const EVERY: Duration = Duration::from_secs(600);

/// Both runners, each of which one worker at a time is. `compact` and `forget` look after the tables
/// of one context. A long compaction asks whether it may go on.
pub async fn upkeep<B: Board, T>(
    leased: &Leased<'_, B>,
    stopping: watch::Receiver<bool>,
    tables: &[(&str, T)],
    compact: impl AsyncFn(&T, &dyn Fn() -> bool) -> Result<(), Failure>,
    forget: impl AsyncFn(&T) -> Result<(), Failure>,
) {
    let compaction = async |goes_on: &dyn Fn() -> bool| {
        round(tables, goes_on, async |of: &T| compact(of, goes_on).await).await
    };
    let retention = async |goes_on: &dyn Fn() -> bool| round(tables, goes_on, &forget).await;
    tokio::join!(
        leased.serve("projection-ledger-compaction", stopping.clone(), compaction),
        leased.serve("projection-generation-retention", stopping, retention),
    );
}

/// Goes through every context once. One whose tables could not be kept does not hold up the others.
async fn round<T>(
    tables: &[(&str, T)],
    goes_on: &dyn Fn() -> bool,
    keep: impl AsyncFn(&T) -> Result<(), Failure>,
) -> Looked {
    let mut failed = Vec::new();
    for (context, of) in tables {
        if !goes_on() {
            break;
        }
        if let Err(failure) = keep(of).await {
            failed.push(format!("{context} ({})", failure.cause.word()));
        }
    }
    match failed.as_slice() {
        [] => Ok((0, EVERY)),
        failed => Err(format!(
            "The tables of these contexts could not be kept: {}.",
            failed.join(", ")
        )),
    }
}

/// How long the refund that waits longest has waited, by stage: with no try to send it on record, and
/// asked of the payment processor but not confirmed. Zero where none waits.
const WAITING: &str = "SELECT
       COALESCE(MAX(waited) FILTER (WHERE NOT asked), 0)::double precision AS reserved,
       COALESCE(MAX(waited) FILTER (WHERE asked), 0)::double precision AS asked
     FROM (
       SELECT GREATEST(EXTRACT(EPOCH FROM now() - CASE
                WHEN tried.asked THEN operation.created_at ELSE operation.updated_at
              END), 0) AS waited,
              tried.asked
       FROM payments_provider_operations AS operation
       CROSS JOIN LATERAL (
         SELECT EXISTS (
           SELECT 1 FROM payments_work_claims AS claim
           WHERE claim.work_kind = 'payment-webhook-effect'
             AND claim.entity_id = operation.operation_key
             AND claim.attempts > 0
             AND claim.last_error IS NOT NULL
         ) AS asked
       ) AS tried
       WHERE operation.status = 'pending'
         AND operation.operation_kind = 'refund-effect'
     ) AS waiting";
const LOOK: Duration = Duration::from_secs(60);

/// The seconds that a refund had waited in each stage when they were last read.
#[derive(Debug, Clone, Copy)]
struct Waits {
    reserved: f64,
    asked: f64,
    read: Instant,
}

impl Waits {
    /// Goes on rising while nothing is read. `unread` says for how long that has been.
    fn now(self) -> [(&'static str, f64); 3] {
        let since = self.read.elapsed().as_secs_f64();
        let goes_on = |seconds: f64| if seconds > 0.0 { seconds + since } else { 0.0 };
        [
            ("reserved", goes_on(self.reserved)),
            ("asked", goes_on(self.asked)),
            ("unread", since),
        ]
    }
}

/// Reads them at once and then every minute until the worker stops. It is no scheduled job, so it
/// goes on while the jobs stand still, the one that asks for refunds among them. `unread` is told of
/// each read that failed.
pub async fn refunds(
    payments: &Upkeep<'_>,
    environment: &'static str,
    stopping: watch::Receiver<bool>,
    unread: impl Fn(Cause),
) {
    let waits = Arc::new(Mutex::new(Waits {
        reserved: 0.0,
        asked: 0.0,
        read: Instant::now(),
    }));
    let exported = Arc::clone(&waits);
    chase_sets_observability::gauge("chase_sets_payments_refund_waiting_seconds", move || {
        let waits = *exported.lock().unwrap_or_else(PoisonError::into_inner);
        waits.now().map(|(stage, seconds)| {
            let labels = [("environment", environment), ("stage", stage)];
            let labels = labels.map(|(name, value)| KeyValue::new(name, value));
            (seconds, labels.to_vec())
        })
    });
    while !*stopping.borrow() {
        let read = tokio::select! {
            read = payments.rows(WAITING) => read,
            () = wait_stop(stopping.clone()) => return,
        };
        let read = read.and_then(|rows| {
            let row = rows.first().ok_or(Cause::Refused)?;
            let seconds = |at: usize| row.try_get(at).map_err(|_| Cause::Refused);
            Ok((seconds(0)?, seconds(1)?))
        });
        match read {
            Ok((reserved, asked)) => {
                *waits.lock().unwrap_or_else(PoisonError::into_inner) = Waits {
                    reserved,
                    asked,
                    read: Instant::now(),
                };
            }
            Err(failure) => unread(failure.cause),
        }
        rest(LOOK, &stopping).await;
    }
}

/// Reads at once and then every minute how late the latest of the worker's timed jobs is, and goes on
/// while the jobs stand still. The value rises while nothing is read. `told` hears of the jobs that
/// the alert is about and of each read that failed.
pub async fn lateness(
    read: impl AsyncFn() -> Result<Vec<(String, f64)>, Failure>,
    environment: &'static str,
    stopping: watch::Receiver<bool>,
    told: impl Fn(Result<&[(String, f64)], Cause>),
) {
    let latest = Arc::new(Mutex::new((Instant::now(), 0.0)));
    let exported = Arc::clone(&latest);
    chase_sets_observability::gauge("chase_sets_worker_job_late_seconds", move || {
        let (read, late) = *exported.lock().unwrap_or_else(PoisonError::into_inner);
        let label = KeyValue::new("environment", environment);
        [(read.elapsed().as_secs_f64() + late, vec![label])]
    });
    while !*stopping.borrow() {
        let late = tokio::select! {
            late = read() => late,
            () = wait_stop(stopping.clone()) => return,
        };
        match late {
            Ok(late) => {
                let seconds = late.first().map_or(0.0, |(_, seconds)| *seconds);
                *latest.lock().unwrap_or_else(PoisonError::into_inner) = (Instant::now(), seconds);
                let of = late.partition_point(|(_, seconds)| *seconds > LATE);
                if of > 0 {
                    told(Ok(&late[..of]));
                }
            }
            Err(failure) => told(Err(failure.cause)),
        }
        rest(LOOK, &stopping).await;
    }
}

/// The seconds at which the alert `worker-job-late` begins.
const LATE: f64 = 600.0;

#[cfg(test)]
#[path = "care_tests.rs"]
mod tests;
