//! The host runs the lease task under its shutdown/drain supervisor, separately
//! from HTTP polling. The body carries only the grant, never a SQL session.

use std::{
    future::poll_fn,
    num::NonZeroU32,
    pin::{Pin, pin},
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
    time::{Duration, Instant},
};

use super::{AcquireError, Failure, LeaseSession, Limits, acquire};

pub trait ControlPool: Send {
    type Session: LeaseSession;

    /// Acquire a drained Platform control session; dropping it returns it or
    /// discards it if its state is ambiguous. No session survives a timer wait.
    fn checkout(
        &mut self,
    ) -> impl Future<Output = Result<Self::Session, SessionError<Self>>> + Send;
}

type SessionError<P> = <<P as ControlPool>::Session as LeaseSession>::Error;

pub trait RenewalTimer: Send {
    /// Both methods and the consuming body use the same monotonic clock.
    fn now(&self) -> Instant;
    fn sleep_until(&mut self, at: Instant) -> impl Future<Output = ()> + Send;
}

pub struct LeaseRequest {
    pub lease_id: String,
    pub connection_key: String,
    pub limits: Limits,
    pub renew_ms: NonZeroU32,
}

#[derive(Debug, Eq, PartialEq)]
pub enum End<E> {
    BodyClosed,
    Shutdown,
    Expired,
    RenewalFailed(Failure<E>),
}

#[derive(Debug, Eq, PartialEq)]
pub enum Report<E> {
    Abandoned,
    InvalidRenewalInterval,
    Limited,
    CheckoutFailed(E),
    AcquireFailed(AcquireError<E>),
    Released {
        end: End<E>,
        release: Result<(), Failure<E>>,
    },
}

pub enum Admission {
    Granted(BodyGrant),
    Limited,
    Unavailable,
}

/// Hold until the streamed body ends or is dropped. A poll driver checks
/// `poll_revoked` before polling its body, even if the body read is pending.
pub struct BodyGrant {
    pub active_connection_count: u32,
    custody: Custody,
}

impl BodyGrant {
    /// Transfer the grant to the response body with its source. The source must
    /// cancel its outstanding work when dropped; the keeper still owns SQL.
    pub fn bind<S>(self, source: S) -> LeasedBody<S> {
        LeasedBody {
            parts: Some((source, self)),
        }
    }

    pub fn is_live(&self, now: Instant) -> bool {
        self.custody
            .state
            .lock()
            .expect("lease handoff")
            .observe_liveness(now)
    }

    pub fn poll_revoked(&self, cx: &mut Context<'_>, now: Instant) -> Poll<()> {
        let mut state = self.custody.state.lock().expect("lease handoff");
        if !state.observe_liveness(now) {
            return Poll::Ready(());
        }
        save_waker(&mut state.body, cx);
        Poll::Pending
    }
}

/// Transport-neutral body custody. It closes the source and relinquishes the
/// grant on revocation, EOF, or transport drop.
pub struct LeasedBody<S> {
    parts: Option<(S, BodyGrant)>,
}

impl<S> LeasedBody<S> {
    /// Use the keeper's monotonic clock, not a timestamp sampled by the caller
    /// before the source poll. A poll that crosses expiry cannot emit a frame.
    pub fn poll_next<T>(
        &mut self,
        cx: &mut Context<'_>,
        mut now: impl FnMut() -> Instant,
        poll_source: impl FnOnce(&mut S, &mut Context<'_>) -> Poll<Option<T>>,
    ) -> Poll<Option<T>> {
        let Some((source, grant)) = &mut self.parts else {
            return Poll::Ready(None);
        };
        if grant.poll_revoked(cx, now()).is_ready() {
            self.parts.take();
            return Poll::Ready(None);
        }
        let next = poll_source(source, cx);
        if matches!(next, Poll::Ready(None)) || !grant.is_live(now()) {
            self.parts.take();
            Poll::Ready(None)
        } else {
            next
        }
    }
}

struct Custody {
    state: Arc<Mutex<State>>,
}

impl Drop for Custody {
    fn drop(&mut self) {
        let wake = {
            let mut state = self.state.lock().expect("lease handoff");
            state.open = false;
            state.task.take()
        };
        wake_one(wake);
    }
}

pub struct AdmissionWaiter(Custody);

impl AdmissionWaiter {
    pub async fn wait(self) -> Admission {
        let decision = poll_fn(|cx| {
            let mut state = self.0.state.lock().expect("lease handoff");
            match state.decision.take() {
                Some(decision @ Decision::Granted(_)) if state.live => Poll::Ready(Some(decision)),
                Some(Decision::Limited) => Poll::Ready(Some(Decision::Limited)),
                _ if !state.live => Poll::Ready(None),
                _ => {
                    save_waker(&mut state.body, cx);
                    Poll::Pending
                }
            }
        })
        .await;
        match decision {
            Some(Decision::Limited) => Admission::Limited,
            Some(Decision::Granted(active_connection_count)) => Admission::Granted(BodyGrant {
                active_connection_count,
                custody: self.0,
            }),
            None => Admission::Unavailable,
        }
    }
}

pub struct LeaseTask(Arc<Mutex<State>>);

struct State {
    open: bool,
    live: bool,
    deadline: Option<Instant>,
    expired_by_body: bool,
    decision: Option<Decision>,
    body: Option<Waker>,
    task: Option<Waker>,
}

impl State {
    fn observe_liveness(&mut self, now: Instant) -> bool {
        if self.live && self.deadline.is_some_and(|deadline| now >= deadline) {
            // The response may be polled before the supervisor's timer.
            self.expired_by_body = true;
            self.live = false;
        }
        self.live && self.deadline.is_some()
    }
}

enum Decision {
    Granted(u32),
    Limited,
}

pub fn handoff() -> (AdmissionWaiter, LeaseTask) {
    let state = Arc::new(Mutex::new(State {
        open: true,
        live: true,
        deadline: None,
        expired_by_body: false,
        decision: None,
        body: None,
        task: None,
    }));
    (
        AdmissionWaiter(Custody {
            state: state.clone(),
        }),
        LeaseTask(state),
    )
}

impl LeaseTask {
    fn confirm_until(&self, deadline: Instant) {
        self.0.lock().expect("lease handoff").deadline = Some(deadline);
    }

    fn publish(&self, decision: Decision) {
        let wake = {
            let mut state = self.0.lock().expect("lease handoff");
            if !state.open {
                return;
            }
            state.decision = Some(decision);
            state.body.take()
        };
        wake_one(wake);
    }

    fn revoke(&self) {
        let wake = {
            let mut state = self.0.lock().expect("lease handoff");
            state.live = false;
            state.body.take()
        };
        wake_one(wake);
    }

    fn poll_end<E>(
        &self,
        mut shutdown: Pin<&mut impl Future<Output = ()>>,
        cx: &mut Context<'_>,
    ) -> Poll<End<E>> {
        {
            let mut state = self.0.lock().expect("lease handoff");
            if state.expired_by_body {
                return Poll::Ready(End::Expired);
            }
            if !state.open {
                return Poll::Ready(End::BodyClosed);
            }
            save_waker(&mut state.task, cx);
        }
        shutdown.as_mut().poll(cx).map(|()| End::Shutdown)
    }

    async fn current_end<E>(
        &self,
        mut shutdown: Pin<&mut impl Future<Output = ()>>,
    ) -> Option<End<E>> {
        poll_fn(|cx| {
            Poll::Ready(match self.poll_end(shutdown.as_mut(), cx) {
                Poll::Ready(reason) => Some(reason),
                Poll::Pending => None,
            })
        })
        .await
    }

    /// Drive this future to completion once started, including on shutdown.
    /// In-flight SQL is not raced against disconnect: an acknowledged commit
    /// after disconnect still has a lease to release. The host bounds DB steps
    /// within its shutdown grace. A lost process can only fall back to expiry.
    pub async fn run<P: ControlPool, T: RenewalTimer>(
        self,
        mut pool: P,
        request: LeaseRequest,
        mut timer: T,
        shutdown: impl Future<Output = ()> + Send,
        mut on_renewal_error: impl FnMut(&SessionError<P>) + Send,
    ) -> Report<SessionError<P>> {
        let LeaseRequest {
            lease_id,
            connection_key,
            limits,
            renew_ms,
        } = request;
        if renew_ms >= limits.ttl_ms {
            return Report::InvalidRenewalInterval;
        }
        let mut shutdown = pin!(shutdown);
        if self
            .current_end::<SessionError<P>>(shutdown.as_mut())
            .await
            .is_some()
        {
            return Report::Abandoned;
        }
        let ttl = Duration::from_millis(u64::from(limits.ttl_ms.get()));
        let interval = Duration::from_millis(u64::from(renew_ms.get()));
        let (acquired, mut deadline) = {
            let mut session = match pool.checkout().await {
                Ok(session) => session,
                Err(error) => return Report::CheckoutFailed(error),
            };
            if self
                .current_end::<SessionError<P>>(shutdown.as_mut())
                .await
                .is_some()
            {
                return Report::Abandoned;
            }
            // Postgres now() is the start of this transaction, not the time
            // COMMIT is acknowledged. Use a conservative local lower bound.
            let deadline = timer.now() + ttl;
            let acquired = acquire(&mut session, lease_id, &connection_key, limits).await;
            (acquired, deadline)
        };
        let lease = match acquired {
            Ok(Some(lease)) => lease,
            Ok(None) => {
                self.publish(Decision::Limited);
                return Report::Limited;
            }
            Err(error) => return Report::AcquireFailed(error),
        };
        let stopped = self.current_end(shutdown.as_mut()).await;
        let end = if let Some(reason) = stopped {
            reason
        } else if timer.now() >= deadline {
            End::Expired
        } else {
            self.confirm_until(deadline);
            self.publish(Decision::Granted(lease.active_connection_count));
            loop {
                let due = (timer.now() + interval).min(deadline);
                let end = {
                    let mut tick = pin!(timer.sleep_until(due));
                    poll_fn(|cx| {
                        if let Poll::Ready(reason) = self.poll_end(shutdown.as_mut(), cx) {
                            return Poll::Ready(Some(reason));
                        }
                        tick.as_mut().poll(cx).map(|()| None)
                    })
                    .await
                };
                if let Some(reason) = end {
                    break reason;
                }
                let started = timer.now();
                if started >= deadline {
                    break End::Expired;
                }
                let (renewed, stopped) = {
                    let mut expiry = pin!(timer.sleep_until(deadline));
                    let mut renew = pin!(async {
                        match pool.checkout().await {
                            Ok(mut session) => lease.renew(&mut session).await,
                            Err(error) => Err(Failure::Operation(error)),
                        }
                    });
                    let mut stopped = None;
                    let result = poll_fn(|cx| {
                        if stopped.is_none() {
                            if let Poll::Ready(reason) = self.poll_end(shutdown.as_mut(), cx) {
                                stopped = Some(reason);
                            } else if expiry.as_mut().poll(cx).is_ready() {
                                stopped = Some(End::Expired);
                            }
                            if stopped.is_some() {
                                self.revoke();
                            }
                        }
                        // Do not cancel SQL on expiry. Drain any late result
                        // before releasing this lease on a new checkout.
                        renew.as_mut().poll(cx)
                    })
                    .await;
                    (result, stopped)
                };
                if let Err(Failure::Operation(error)) = &renewed {
                    on_renewal_error(error);
                }
                if let Some(reason) = stopped {
                    break reason;
                }
                if timer.now() >= deadline {
                    break End::Expired;
                }
                match renewed {
                    Ok(true) => {
                        deadline = started + ttl;
                        self.confirm_until(deadline);
                    }
                    Ok(false) => break End::Expired,
                    // Retry a failed operation without extending the last
                    // confirmed deadline. Only a positive acknowledgement renews it.
                    Err(Failure::Operation(_)) => {}
                    Err(error) => break End::RenewalFailed(error),
                }
            }
        };
        // Revoke before potentially slow cleanup. A dead lease cannot keep
        // granting outbox reads while another process takes its capacity.
        self.revoke();
        let release = match pool.checkout().await {
            Ok(mut session) => lease.release(&mut session).await,
            Err(error) => Err(Failure::Operation(error)),
        };
        Report::Released { end, release }
    }
}

impl Drop for LeaseTask {
    fn drop(&mut self) {
        self.revoke();
    }
}

fn save_waker(slot: &mut Option<Waker>, cx: &Context<'_>) {
    if !slot.as_ref().is_some_and(|old| old.will_wake(cx.waker())) {
        *slot = Some(cx.waker().clone());
    }
}

fn wake_one(waker: Option<Waker>) {
    if let Some(waker) = waker {
        waker.wake();
    }
}
