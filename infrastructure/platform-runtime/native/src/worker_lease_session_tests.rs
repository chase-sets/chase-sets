use std::{
    cell::{Cell, RefCell},
    future::{pending, ready},
    task::{Context, Waker},
};

use super::*;

const LEASE: &str = "projection-group:identity.identity-founders-cohort-projection";
const OWNER: &str = "founder-worker";
const FENCE: i64 = 9_007_199_254_740_993;

struct Store {
    steps: RefCell<Vec<&'static str>>,
    acquire_ready: Cell<bool>,
    contended: bool,
    renewal: Cell<Option<Result<u64, &'static str>>>,
    release_error: Option<&'static str>,
}

impl Default for Store {
    fn default() -> Self {
        Self {
            steps: RefCell::new(Vec::new()),
            acquire_ready: Cell::new(true),
            contended: false,
            renewal: Cell::new(Some(Ok(1))),
            release_error: None,
        }
    }
}

impl WorkerLeaseStore for Store {
    type Error = &'static str;

    async fn acquire(
        &self,
        sql: &'static str,
        args: [&str; 3],
        metadata: &Value,
    ) -> Result<Option<WorkerLeaseRow>, Self::Error> {
        assert!(sql.contains("INSERT INTO platform_control_lease_fencing_tokens"));
        assert_eq!(args, [LEASE, OWNER, "30"]);
        assert_eq!(metadata["runnerKind"], "projection-group");
        self.steps.borrow_mut().push("acquire");
        wait_for(&self.acquire_ready).await;
        self.steps.borrow_mut().push("acquire-finished");
        Ok((!self.contended).then(|| WorkerLeaseRow {
            lease_name: LEASE.to_owned(),
            owner_id: OWNER.to_owned(),
            expires_at_ms: 1_000,
            fencing_token: FENCE,
        }))
    }

    async fn renew(
        &self,
        sql: &'static str,
        args: [&str; 2],
        fence: i64,
        ttl: &str,
    ) -> Result<u64, Self::Error> {
        assert!(sql.contains("UPDATE platform_control_leases"));
        assert_eq!((args, fence, ttl), ([LEASE, OWNER], FENCE, "30"));
        self.steps.borrow_mut().push("renew");
        let result = poll_fn(|_| self.renewal.get().map_or(Poll::Pending, Poll::Ready)).await;
        self.steps.borrow_mut().push("renew-finished");
        result
    }

    async fn release(
        &self,
        sql: &'static str,
        args: [&str; 2],
        fence: i64,
    ) -> Result<(), Self::Error> {
        assert!(sql.contains("DELETE FROM platform_control_leases"));
        assert_eq!((args, fence), ([LEASE, OWNER], FENCE));
        self.steps.borrow_mut().push("release");
        self.release_error.map_or(Ok(()), Err)
    }
}

fn request() -> WorkerLeaseRequest<'static> {
    WorkerLeaseRequest {
        lease_name: LEASE,
        owner_id: OWNER,
        ttl_ms: 30,
        metadata: serde_json::json!({ "runnerKind": "projection-group" })
            .as_object()
            .cloned(),
    }
}

async fn wait_for(flag: &Cell<bool>) {
    poll_fn(|_| {
        if flag.get() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
}

fn timer(now: &Cell<u64>, delay: u64) -> impl Future<Output = ()> {
    assert!(delay <= 10);
    let due = now.get() + delay;
    poll_fn(move |_| {
        if now.get() >= due {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
}

#[test]
fn slow_lease_replies_do_not_defer_the_next_renewal() {
    let store = Store {
        acquire_ready: Cell::new(false),
        renewal: Cell::new(None),
        ..Store::default()
    };
    let current = Cell::new(0);
    let mut cx = Context::from_waker(Waker::noop());
    let mut session = pin!(run_worker_lease_session(
        &store,
        request(),
        10,
        || current.get(),
        |delay| timer(&current, delay),
        pending(),
        async |held| {
            poll_fn(|_| {
                assert!(held.is_active(current.get()));
                if current.get() == 48 {
                    Poll::Ready(WorkerLeaseWork::Drained(()))
                } else {
                    Poll::Pending
                }
            })
            .await
        },
    ));
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    current.set(20);
    store.acquire_ready.set(true);
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(store.steps.borrow().last(), Some(&"renew"));
    // The t=20 request replies before the original t=30 expiry. Its next
    // attempt is due at t=30, not ten milliseconds after the t=29 reply.
    current.set(29);
    store.renewal.set(Some(Ok(1)));
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    current.set(30);
    store.renewal.set(None);
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(
        *store.steps.borrow(),
        [
            "acquire",
            "acquire-finished",
            "renew",
            "renew-finished",
            "renew"
        ]
    );
    store.renewal.set(Some(Ok(1)));
    current.set(48);
    assert_eq!(
        session.as_mut().poll(&mut cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::WorkFinished,
            work: Some(()),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        }))
    );
}

#[test]
fn drained_work_cannot_mask_an_outstanding_renewal() {
    for (at, renewal, stop) in [
        (11, Ok(1), WorkerLeaseStop::WorkFinished),
        (11, Ok(0), WorkerLeaseStop::RenewalLost),
        (31, Ok(0), WorkerLeaseStop::RenewalLost),
        (31, Ok(1), WorkerLeaseStop::RenewalLost),
        (
            11,
            Err("lost reply"),
            WorkerLeaseStop::RenewalError("lost reply"),
        ),
    ] {
        let store = Store {
            renewal: Cell::new(None),
            ..Store::default()
        };
        let now = Cell::new(0);
        let mut cx = Context::from_waker(Waker::noop());
        let mut session = pin!(run_worker_lease_session(
            &store,
            request(),
            10,
            || now.get(),
            |delay| timer(&now, delay),
            pending(),
            async |_| {
                timer(&now, 10).await;
                WorkerLeaseWork::Drained(42)
            },
        ));
        assert!(session.as_mut().poll(&mut cx).is_pending());
        now.set(10);
        assert!(session.as_mut().poll(&mut cx).is_pending());
        assert_eq!(store.steps.borrow().last(), Some(&"renew"));
        now.set(at);
        store.renewal.set(Some(renewal));
        assert_eq!(
            session.as_mut().poll(&mut cx),
            Poll::Ready(Ok(WorkerLeaseSession::Held {
                stop,
                work: Some(42),
                release: WorkerLeaseRelease::Attempted(Ok(())),
            }))
        );
    }
}

#[test]
fn pre_stopped_and_contended_workers_never_run_or_release() {
    let store = Store {
        contended: true,
        ..Store::default()
    };
    let mut cx = Context::from_waker(Waker::noop());
    for stopped in [false, true] {
        store.steps.borrow_mut().clear();
        let mut session = pin!(run_worker_lease_session(
            &store,
            request(),
            10,
            || 0,
            |_| pending(),
            async {
                if !stopped {
                    pending().await
                }
            },
            async |_| -> WorkerLeaseWork<()> { panic!("not an owner") },
        ));
        assert_eq!(
            session.as_mut().poll(&mut cx),
            Poll::Ready(Ok(if stopped {
                WorkerLeaseSession::Draining
            } else {
                WorkerLeaseSession::Contended
            }))
        );
        assert_eq!(
            store.steps.borrow().as_slice(),
            if stopped {
                &[][..]
            } else {
                &["acquire", "acquire-finished"][..]
            }
        );
    }
}

#[test]
fn shutdown_during_acquire_never_invokes_work_and_releases_the_received_fence() {
    let store = Store {
        acquire_ready: Cell::new(false),
        ..Store::default()
    };
    let shutdown = Cell::new(false);
    let mut cx = Context::from_waker(Waker::noop());
    let mut session = pin!(run_worker_lease_session(
        &store,
        request(),
        10,
        || 0,
        |_| pending(),
        wait_for(&shutdown),
        async |_| -> WorkerLeaseWork<()> {
            panic!("a receipt acquired during shutdown is cleanup only")
        },
    ));
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    shutdown.set(true);
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(*store.steps.borrow(), ["acquire"]);
    store.acquire_ready.set(true);
    assert_eq!(
        session.as_mut().poll(&mut cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::Shutdown,
            work: None,
            release: WorkerLeaseRelease::Attempted(Ok(())),
        }))
    );
    assert_eq!(
        *store.steps.borrow(),
        ["acquire", "acquire-finished", "release"]
    );
}

#[test]
fn successful_renewal_extends_the_guard_and_then_loss_drains_work_before_release() {
    let store = Store::default();
    let current = Cell::new(0);
    let saw_live_after_original_deadline = Cell::new(false);
    let clean = Cell::new(false);
    let mut cx = Context::from_waker(Waker::noop());
    let mut session = pin!(run_worker_lease_session(
        &store,
        request(),
        10,
        || current.get(),
        |delay| timer(&current, delay),
        pending(),
        async |held| {
            assert!(held.is_active(current.get()));
            store.steps.borrow_mut().push("begin");
            poll_fn(|_| {
                if held.is_active(current.get()) {
                    if current.get() > 30 {
                        saw_live_after_original_deadline.set(true);
                    }
                    Poll::Pending
                } else if clean.get() {
                    store.steps.borrow_mut().push("rollback");
                    Poll::Ready(WorkerLeaseWork::Drained("rolled back"))
                } else {
                    Poll::Pending
                }
            })
            .await
        },
    ));
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    for now in [10, 25, 35] {
        current.set(now);
        assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    }
    assert!(saw_live_after_original_deadline.get());
    store.renewal.set(Some(Ok(0)));
    current.set(45);
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(store.steps.borrow().last(), Some(&"renew-finished"));
    clean.set(true);
    assert_eq!(
        session.as_mut().poll(&mut cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::RenewalLost,
            work: Some("rolled back"),
            release: WorkerLeaseRelease::Attempted(Ok(())),
        }))
    );
    let steps = store.steps.borrow();
    assert_eq!(
        &steps[steps.len() - 3..],
        ["renew-finished", "rollback", "release"]
    );
}

#[test]
fn shutdown_waits_for_both_cleanup_and_an_already_submitted_renewal() {
    shutdown_with_pending_renewal(true);
}

#[test]
fn shutdown_with_unconfirmed_rollback_never_releases_even_after_renewal_drains() {
    shutdown_with_pending_renewal(false);
}

fn shutdown_with_pending_renewal(rollback_confirmed: bool) {
    let store = Store {
        renewal: Cell::new(None),
        release_error: Some("release failed"),
        ..Store::default()
    };
    let current = Cell::new(0);
    let shutdown = Cell::new(false);
    let mut cx = Context::from_waker(Waker::noop());
    let mut session = pin!(run_worker_lease_session(
        &store,
        request(),
        10,
        || current.get(),
        |delay| timer(&current, delay),
        wait_for(&shutdown),
        async |held| {
            store.steps.borrow_mut().push("begin");
            poll_fn(|_| {
                if held.is_active(current.get()) {
                    Poll::Pending
                } else {
                    store.steps.borrow_mut().push("rollback");
                    Poll::Ready(if rollback_confirmed {
                        WorkerLeaseWork::Drained(Err::<(), _>("closed"))
                    } else {
                        WorkerLeaseWork::DrainUnconfirmed(Err("rollback unconfirmed"))
                    })
                }
            })
            .await
        },
    ));
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    current.set(10);
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    shutdown.set(true);
    assert_eq!(session.as_mut().poll(&mut cx), Poll::Pending);
    assert_eq!(
        *store.steps.borrow(),
        ["acquire", "acquire-finished", "begin", "renew", "rollback"]
    );
    store.renewal.set(Some(Ok(1)));
    assert_eq!(
        session.as_mut().poll(&mut cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::Shutdown,
            work: Some(Err(if rollback_confirmed {
                "closed"
            } else {
                "rollback unconfirmed"
            })),
            release: if rollback_confirmed {
                WorkerLeaseRelease::Attempted(Err("release failed"))
            } else {
                WorkerLeaseRelease::WithheldUnconfirmedDrain
            },
        }))
    );
    let steps = store.steps.borrow();
    let expected: &[_] = if rollback_confirmed {
        &["renew-finished", "release"]
    } else {
        &["renew-finished"]
    };
    assert_eq!(&steps[5..], expected);
}

#[test]
fn invalid_schedule_refuses_and_late_receipt_is_cleanup_only() {
    let store = Store {
        acquire_ready: Cell::new(false),
        ..Store::default()
    };
    let current = Cell::new(0);
    let mut cx = Context::from_waker(Waker::noop());
    let mut invalid = pin!(run_worker_lease_session(
        &store,
        request(),
        30,
        || 0,
        |_| pending(),
        pending(),
        async |_| WorkerLeaseWork::Drained(()),
    ));
    assert_eq!(
        invalid.as_mut().poll(&mut cx),
        Poll::Ready(Err(WorkerLeaseSessionError::InvalidRequest))
    );
    assert!(store.steps.borrow().is_empty());
    let mut delayed = pin!(run_worker_lease_session(
        &store,
        request(),
        10,
        || current.get(),
        |_| ready(()),
        pending(),
        async |_| -> WorkerLeaseWork<()> { panic!("late receipt cannot run") },
    ));
    assert_eq!(delayed.as_mut().poll(&mut cx), Poll::Pending);
    current.set(30);
    store.acquire_ready.set(true);
    assert_eq!(
        delayed.as_mut().poll(&mut cx),
        Poll::Ready(Ok(WorkerLeaseSession::Held {
            stop: WorkerLeaseStop::Expired,
            work: None,
            release: WorkerLeaseRelease::Attempted(Ok(())),
        }))
    );
    assert_eq!(
        *store.steps.borrow(),
        ["acquire", "acquire-finished", "release"]
    );
}
