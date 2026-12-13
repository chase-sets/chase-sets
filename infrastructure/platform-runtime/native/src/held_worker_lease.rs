use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use serde_json::Value;

use crate::{WorkerLease, WorkerLeaseAcquireError, WorkerLeaseRequest, WorkerLeaseRow};

#[derive(Debug, Eq, PartialEq)]
pub enum HeldWorkerLeaseAcquireError<E> {
    InvalidTtl,
    Acquire(WorkerLeaseAcquireError<E>),
}

#[derive(Debug, Eq, PartialEq)]
pub enum WorkerLeaseRenewal {
    Renewed,
    /// No second query was made. The caller must still check the live guard.
    InFlight,
    Lost,
}

/// A worker receipt with a conservative local validity window. All times are
/// milliseconds from the same host monotonic clock, not PostgreSQL wall time.
/// Execute acquisition and renewal as fresh autocommit statements: their
/// PostgreSQL `now()` must not come from an already-open transaction.
/// Check this guard around durable effects and still fence the target writes.
pub struct HeldWorkerLease {
    lease: WorkerLease,
    ttl_ms: u64,
    // Zero is terminal for this receipt, even if an in-flight query succeeds.
    valid_until: AtomicU64,
    renewing: AtomicBool,
}

impl HeldWorkerLease {
    pub async fn acquire<E>(
        request: WorkerLeaseRequest<'_>,
        mut monotonic_ms: impl FnMut() -> u64,
        run: impl AsyncFnOnce(&'static str, [&str; 3], &Value) -> Result<Option<WorkerLeaseRow>, E>,
    ) -> Result<Option<Self>, HeldWorkerLeaseAcquireError<E>> {
        use HeldWorkerLeaseAcquireError::{Acquire, InvalidTtl};
        let ttl_ms = request.ttl_ms;
        let started = monotonic_ms();
        let deadline = started
            .checked_add(ttl_ms)
            .filter(|_| ttl_ms != 0)
            .ok_or(InvalidTtl)?;
        let Some(lease) = WorkerLease::acquire(request, run).await.map_err(Acquire)? else {
            return Ok(None);
        };
        let observed = monotonic_ms();
        // If the reply was late, return the receipt for fenced cleanup only.
        let valid_until = if (started..deadline).contains(&observed) {
            deadline
        } else {
            0
        };
        Ok(Some(Self {
            lease,
            ttl_ms,
            valid_until: AtomicU64::new(valid_until),
            renewing: AtomicBool::new(false),
        }))
    }

    pub fn receipt(&self) -> &WorkerLeaseRow {
        self.lease.receipt()
    }

    pub fn is_active(&self, now_ms: u64) -> bool {
        self.active_deadline(now_ms).is_some()
    }

    /// Stop admitting work at once when the runner is drained or cancelled.
    /// The caller still lets any active transaction roll back before release.
    pub fn stop(&self) {
        self.valid_until.store(0, Ordering::Release);
    }

    pub async fn renew<E>(
        &self,
        mut monotonic_ms: impl FnMut() -> u64,
        run: impl AsyncFnOnce(&'static str, [&str; 2], i64, &str) -> Result<u64, E>,
    ) -> Result<WorkerLeaseRenewal, E> {
        use WorkerLeaseRenewal::{InFlight, Lost, Renewed};
        if self.renewing.swap(true, Ordering::AcqRel) {
            return Ok(InFlight);
        }
        let mut attempt = RenewalAttempt {
            held: self,
            extended: false,
        };
        let started = monotonic_ms();
        let Some(prior_deadline) = self.active_deadline(started) else {
            return Ok(Lost);
        };
        let Some(next_deadline) = started.checked_add(self.ttl_ms) else {
            return Ok(Lost);
        };
        let rows = self.lease.renew_rows(self.ttl_ms, run).await?;
        let observed = monotonic_ms();
        if rows != 1 || !(started..prior_deadline).contains(&observed) || observed >= next_deadline
        {
            return Ok(Lost);
        }
        // A concurrent stop or observation of expiry wins. In particular,
        // do not time the new window from when the database reply reached us.
        if self
            .valid_until
            .compare_exchange(
                prior_deadline,
                next_deadline,
                Ordering::AcqRel,
                Ordering::Acquire,
            )
            .is_err()
        {
            return Ok(Lost);
        }
        attempt.extended = true;
        Ok(Renewed)
    }

    /// Release only this receipt. A newer owner's token is never affected.
    pub async fn release<E>(
        self,
        run: impl AsyncFnOnce(&'static str, [&str; 2], i64) -> Result<(), E>,
    ) -> Result<(), E> {
        self.lease.release(run).await
    }

    fn active_deadline(&self, now_ms: u64) -> Option<u64> {
        let mut deadline = self.valid_until.load(Ordering::Acquire);
        loop {
            if deadline == 0 {
                return None;
            }
            if now_ms < deadline {
                return Some(deadline);
            }
            match self.valid_until.compare_exchange_weak(
                deadline,
                0,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return None,
                Err(current) => deadline = current,
            }
        }
    }
}

struct RenewalAttempt<'a> {
    held: &'a HeldWorkerLease,
    extended: bool,
}

impl Drop for RenewalAttempt<'_> {
    fn drop(&mut self) {
        // A dropped renewal may have executed remotely. Its result does not
        // prove that we can still serve work on this fence.
        if !self.extended {
            self.held.stop();
        }
        self.held.renewing.store(false, Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::future::{Future, poll_fn};
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    use super::*;

    const NAME: &str = "projection-group:identity.identity-founders-cohort-projection";
    const OWNER: &str = "fixture-worker";
    const TTL: u64 = 50;
    const TOKEN: i64 = 9_007_199_254_740_995;

    fn complete<T>(future: impl Future<Output = T>) -> T {
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            panic!("fixture yielded unexpectedly");
        };
        result
    }

    fn request(ttl_ms: u64) -> WorkerLeaseRequest<'static> {
        WorkerLeaseRequest {
            lease_name: NAME,
            owner_id: OWNER,
            ttl_ms,
            metadata: None,
        }
    }

    fn receipt() -> WorkerLeaseRow {
        WorkerLeaseRow {
            lease_name: NAME.into(),
            owner_id: OWNER.into(),
            fencing_token: TOKEN,
            expires_at_ms: 50_000,
        }
    }

    fn acquired(now: &Cell<u64>, observed: u64) -> HeldWorkerLease {
        complete(HeldWorkerLease::acquire(
            request(TTL),
            || now.get(),
            async |statement, bindings, _| {
                assert!(statement.contains("platform_control_lease_fencing_tokens"));
                assert_eq!(bindings, [NAME, OWNER, "50"]);
                now.set(observed);
                Ok::<_, ()>(Some(receipt()))
            },
        ))
        .unwrap()
        .unwrap()
    }

    #[test]
    fn contention_produces_no_live_guard_and_invalid_ttl_never_queries() {
        assert!(
            complete(HeldWorkerLease::acquire(
                request(TTL),
                || 100,
                async |_, _, _| Ok::<_, ()>(None),
            ))
            .unwrap()
            .is_none()
        );
        for (now, ttl) in [(100, 0), (u64::MAX - 1, 2)] {
            assert!(matches!(
                complete(HeldWorkerLease::acquire::<()>(
                    request(ttl),
                    || now,
                    async |_, _, _| panic!("invalid TTL cannot query Postgres"),
                )),
                Err(HeldWorkerLeaseAcquireError::InvalidTtl)
            ));
        }
    }

    #[test]
    fn late_acquisition_is_only_a_fenced_cleanup_receipt() {
        let held = acquired(&Cell::new(100), 150);
        assert!(!held.is_active(150));
        assert_eq!(
            complete(held.renew::<()>(|| 151, async |_, _, _, _| panic!("cannot renew"))),
            Ok(WorkerLeaseRenewal::Lost),
        );
        complete(held.release(async |sql, identity, token| {
            assert!(sql.contains("DELETE FROM platform_control_leases"));
            assert_eq!((identity, token), ([NAME, OWNER], TOKEN));
            Ok::<_, ()>(())
        }))
        .unwrap();
    }

    #[test]
    fn renewal_uses_the_exact_fence_and_times_from_send_not_reply() {
        let now = Cell::new(100);
        let held = acquired(&now, 105);
        now.set(120);
        let result = complete(held.renew(
            || now.get(),
            async |sql, identity, token, ttl| {
                assert!(sql.contains("AND expires_at > now()"));
                assert_eq!((identity, token, ttl), ([NAME, OWNER], TOKEN, "50"));
                now.set(140);
                Ok::<_, ()>(1)
            },
        ));
        assert_eq!(result, Ok(WorkerLeaseRenewal::Renewed));
        assert!(held.is_active(169));
        assert!(!held.is_active(170));
    }

    #[test]
    fn zero_wrong_count_and_transport_failure_stop_admitting_effects() {
        for reply in [Ok(0), Ok(2), Err("lost connection")] {
            let now = Cell::new(100);
            let held = acquired(&now, 105);
            let output = complete(held.renew(|| now.get(), async |_, _, _, _| reply));
            assert_eq!(output, reply.map(|_| WorkerLeaseRenewal::Lost));
            assert!(!held.is_active(106));
        }
    }

    #[test]
    fn one_pending_renewal_cannot_outlive_cancel_expiry_or_drop() {
        for stop in ["cancel", "expire", "drop", "late reply"] {
            let now = Cell::new(100);
            let held = acquired(&now, 105);
            let reply_ready = Cell::new(false);
            let mut renewal = Box::pin(held.renew(
                || now.get(),
                async |_, _, _, _| {
                    poll_fn(|_| {
                        if reply_ready.get() {
                            Poll::Ready(Ok::<_, ()>(1))
                        } else {
                            Poll::Pending
                        }
                    })
                    .await
                },
            ));
            let mut cx = Context::from_waker(Waker::noop());
            assert!(renewal.as_mut().poll(&mut cx).is_pending());
            assert_eq!(
                complete(
                    held.renew::<()>(|| now.get(), async |_, _, _, _| panic!("duplicate renewal"))
                ),
                Ok(WorkerLeaseRenewal::InFlight),
            );
            match stop {
                "cancel" => held.stop(),
                "expire" => {
                    now.set(150);
                    assert!(!held.is_active(now.get()));
                }
                "late reply" => now.set(151),
                "drop" => {
                    drop(renewal);
                    assert!(!held.is_active(now.get()));
                    continue;
                }
                _ => unreachable!(),
            }
            reply_ready.set(true);
            assert_eq!(
                renewal.as_mut().poll(&mut cx),
                Poll::Ready(Ok(WorkerLeaseRenewal::Lost))
            );
            assert!(!held.is_active(now.get()));
        }
    }
}
