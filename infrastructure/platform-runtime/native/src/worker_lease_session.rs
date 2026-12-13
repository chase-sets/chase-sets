use std::{
    future::{Future, poll_fn},
    pin::pin,
    task::Poll,
};

use serde_json::Value;

use crate::{
    HeldWorkerLease, HeldWorkerLeaseAcquireError, WorkerLeaseRenewal, WorkerLeaseRequest,
    WorkerLeaseRow,
};

#[cfg(test)]
#[path = "worker_lease_session_tests.rs"]
mod tests;

/// Fixed autocommit control-plane operations. The host supplies a bounded
/// transport with deadline and connection-discard behavior; this port adds
/// no database or role selection.
pub trait WorkerLeaseStore {
    type Error;

    fn acquire(
        &self,
        statement: &'static str,
        ids_and_ttl: [&str; 3],
        metadata: &Value,
    ) -> impl Future<Output = Result<Option<WorkerLeaseRow>, Self::Error>>;

    fn renew(
        &self,
        statement: &'static str,
        ids: [&str; 2],
        fence: i64,
        ttl: &str,
    ) -> impl Future<Output = Result<u64, Self::Error>>;

    fn release(
        &self,
        statement: &'static str,
        ids: [&str; 2],
        fence: i64,
    ) -> impl Future<Output = Result<(), Self::Error>>;
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseSessionError<E> {
    InvalidRequest,
    Acquire(HeldWorkerLeaseAcquireError<E>),
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseStop<E> {
    WorkFinished,
    Shutdown,
    Expired,
    RenewalLost,
    RenewalError(E),
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseWork<W> {
    Drained(W),
    DrainUnconfirmed(W),
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseRelease<E> {
    Attempted(Result<(), E>),
    WithheldUnconfirmedDrain,
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseSession<W, L> {
    Contended,
    Draining,
    Held {
        stop: WorkerLeaseStop<L>,
        work: Option<W>,
        release: WorkerLeaseRelease<L>,
    },
}

/// One ownership interval, potentially serving multiple passes. Shutdown or
/// renewal loss closes the guard without dropping the work future: it must
/// drive any active transaction to rollback or discard and confirm it drained.
/// Without that proof the lease is left to expire. A submitted acquire or
/// renew is driven to completion before deciding on exact-token release.
/// The host drives this future through orderly shutdown and bounds the
/// individual transport operations. This is not a scheduler or a retry loop.
pub async fn run_worker_lease_session<S: WorkerLeaseStore, W, D: Future<Output = ()>>(
    store: &S,
    request: WorkerLeaseRequest<'_>,
    renew_interval_ms: u64,
    monotonic_ms: impl Fn() -> u64,
    wait_ms: impl Fn(u64) -> D,
    shutdown: impl Future<Output = ()>,
    run: impl AsyncFnOnce(&HeldWorkerLease) -> WorkerLeaseWork<W>,
) -> Result<WorkerLeaseSession<W, S::Error>, WorkerLeaseSessionError<S::Error>> {
    use WorkerLeaseSessionError::{Acquire, InvalidRequest};
    if renew_interval_ms == 0
        || renew_interval_ms >= request.ttl_ms
        || request.lease_name.is_empty()
        || request.owner_id.is_empty()
    {
        return Err(InvalidRequest);
    }
    let mut shutdown = pin!(shutdown);
    let mut stopping = false;
    let mut submitted_at = None;
    let acquired = {
        let mut acquire = pin!(HeldWorkerLease::acquire(
            request,
            &monotonic_ms,
            async |sql, args, metadata| store.acquire(sql, args, metadata).await
        ));
        poll_fn(|cx| {
            if !stopping && shutdown.as_mut().poll(cx).is_ready() {
                stopping = true;
            }
            if submitted_at.is_none() && stopping {
                return Poll::Ready(Ok(None));
            }
            submitted_at.get_or_insert_with(&monotonic_ms);
            acquire.as_mut().poll(cx)
        })
        .await
        .map_err(Acquire)?
    };
    let Some(held) = acquired else {
        return Ok(if stopping {
            WorkerLeaseSession::Draining
        } else {
            WorkerLeaseSession::Contended
        });
    };

    let (stop, work) = if stopping {
        held.stop();
        (WorkerLeaseStop::Shutdown, None)
    } else if !held.is_active(monotonic_ms()) {
        (WorkerLeaseStop::Expired, None)
    } else {
        // The guard counts TTL from submission, not response. A slow reply
        // must not add its latency to the next renewal interval.
        let wait_after = |sent_at| {
            wait_ms(renew_interval_ms.saturating_sub(monotonic_ms().saturating_sub(sent_at)))
        };
        let mut work = pin!(run(&held));
        let mut started = false;
        let mut done = false;
        let mut completed = None;
        let mut stop = None;
        let mut timer = Some(Box::pin(wait_after(
            submitted_at.expect("a received lease had a submitted acquire"),
        )));
        let mut renewal = None;
        let renew = || {
            held.renew(&monotonic_ms, async |sql, args, fence, ttl| {
                store.renew(sql, args, fence, ttl).await
            })
        };
        poll_fn(|cx| {
            if stop.is_none() && shutdown.as_mut().poll(cx).is_ready() {
                held.stop();
                stop = Some(WorkerLeaseStop::Shutdown);
                timer = None;
            }
            if timer
                .as_mut()
                .is_some_and(|timer| timer.as_mut().poll(cx).is_ready())
            {
                timer = None;
                renewal = Some((monotonic_ms(), Box::pin(renew())));
            }
            if let Some((sent_at, future)) = renewal.as_mut()
                && let Poll::Ready(result) = future.as_mut().poll(cx)
            {
                let sent_at = *sent_at;
                renewal = None;
                // Finishing work cancels the timer, not a renewal already submitted.
                // Only a confirmed renewal may preserve WorkFinished.
                if matches!(stop, None | Some(WorkerLeaseStop::WorkFinished)) {
                    match result {
                        Ok(WorkerLeaseRenewal::Renewed) => {
                            if !done {
                                timer = Some(Box::pin(wait_after(sent_at)));
                                cx.waker().wake_by_ref();
                            }
                        }
                        Ok(WorkerLeaseRenewal::Lost | WorkerLeaseRenewal::InFlight) => {
                            held.stop();
                            stop = Some(WorkerLeaseStop::RenewalLost);
                        }
                        Err(error) => {
                            held.stop();
                            stop = Some(WorkerLeaseStop::RenewalError(error));
                        }
                    }
                }
            }
            if !done {
                if !started && stop.is_some() {
                    done = true;
                } else {
                    started = true;
                    if let Poll::Ready(result) = work.as_mut().poll(cx) {
                        completed = Some(result);
                        done = true;
                        if stop.is_none() {
                            stop = Some(if held.is_active(monotonic_ms()) {
                                WorkerLeaseStop::WorkFinished
                            } else {
                                WorkerLeaseStop::Expired
                            });
                            timer = None;
                        }
                    }
                }
            }
            if done && renewal.is_none() {
                held.stop();
                Poll::Ready((
                    stop.take().expect("completed work stops the lease"),
                    completed.take(),
                ))
            } else {
                Poll::Pending
            }
        })
        .await
    };
    let (work, drained) = match work {
        Some(WorkerLeaseWork::Drained(work)) => (Some(work), true),
        Some(WorkerLeaseWork::DrainUnconfirmed(work)) => (Some(work), false),
        None => (None, true),
    };
    let release = if drained {
        WorkerLeaseRelease::Attempted(
            held.release(async |sql, args, fence| store.release(sql, args, fence).await)
                .await,
        )
    } else {
        WorkerLeaseRelease::WithheldUnconfirmedDrain
    };
    Ok(WorkerLeaseSession::Held {
        stop,
        work,
        release,
    })
}
