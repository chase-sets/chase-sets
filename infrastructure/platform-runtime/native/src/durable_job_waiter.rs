use std::{
    collections::HashMap,
    future::{Future, poll_fn},
    pin::pin,
    sync::{Arc, Mutex, MutexGuard},
    task::{Poll, Waker},
};

use crate::work_signal_notification::durable_job_wake_identity;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum DurableJobWaitOutcome {
    Notified,
    TimedOut,
    Aborted,
}

#[derive(Debug, Eq, PartialEq)]
pub struct InvalidDurableJobNotificationChannel;

pub struct DurableJobNotification {
    pub channel: String,
    pub payload: Option<String>,
}

/// The host supplies one admitted, dedicated listener for the given channel.
/// Receiving must be cancellation-safe. Closing must settle that session
/// (unlisten and release or discard); it may not close a shared pool.
pub trait DurableJobNotificationSession {
    type Error;
    fn channel(&self) -> &str;
    fn receive(
        &mut self,
    ) -> impl Future<Output = Result<Option<DurableJobNotification>, Self::Error>>;
    fn close(self) -> impl Future<Output = Result<(), Self::Error>>;
}

/// A narrow owner-supplied factory for one configured listener. Open must
/// return a ready-to-receive dedicated session, or settle any attempt that
/// failed before returning an error. The driver cannot select a connection.
pub trait DurableJobNotificationSource {
    type Session: DurableJobNotificationSession;
    type Error;

    fn open(&mut self) -> impl Future<Output = Result<Self::Session, Self::Error>>;
}

#[derive(Debug)]
pub enum DurableJobListenerEvent<OpenError, ReceiveError> {
    OpenFailed(OpenError),
    ReceiveFailed(ReceiveError),
}

#[derive(Debug)]
pub struct DurableJobListenerFailure<E> {
    pub channel_mismatch: bool,
    pub receive: Option<E>,
    pub close: Option<E>,
}

struct Registration {
    job: Box<str>,
    result: Option<DurableJobWaitOutcome>,
    waker: Option<Waker>,
}

#[derive(Default)]
struct State {
    stopped: bool,
    driver: Option<Waker>,
    demand: Option<Waker>,
    next_id: u64,
    waiting: HashMap<u64, Registration>,
}

/// Wake hints only. A match does not authorize a read, supply event data,
/// or advance the caller's cursor. Poll fallback uses the caller's deadline.
#[derive(Clone)]
pub struct DurableJobWaiter {
    channel: Arc<str>,
    state: Arc<Mutex<State>>,
}

/// Unique listener driver. On EOF/failure it closes the current session;
/// pending waits continue toward their existing poll deadline.
pub struct DurableJobListener(DurableJobWaiter);

impl DurableJobWaiter {
    pub fn new(
        channel: &str,
    ) -> Result<(Self, DurableJobListener), InvalidDurableJobNotificationChannel> {
        let bytes = channel.as_bytes();
        if bytes.len() > 63
            || !bytes
                .first()
                .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
            || !bytes
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
        {
            return Err(InvalidDurableJobNotificationChannel);
        }
        let waiter = Self {
            channel: Arc::from(channel),
            state: Default::default(),
        };
        Ok((waiter.clone(), DurableJobListener(waiter)))
    }

    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().expect("durable job waiter poisoned")
    }

    pub async fn wait(
        &self,
        job_id: &str,
        until_poll: impl Future<Output = ()>,
        cancelled: impl Future<Output = ()>,
    ) -> DurableJobWaitOutcome {
        let mut cancelled = pin!(cancelled);
        if poll_fn(|cx| Poll::Ready(cancelled.as_mut().poll(cx).is_ready())).await {
            return DurableJobWaitOutcome::Aborted;
        }
        let (id, demand) = {
            let mut state = self.state();
            if state.stopped {
                return DurableJobWaitOutcome::Aborted;
            }
            let id = state.next_id;
            state.next_id = id.checked_add(1).expect("durable job wait id exhausted");
            state.waiting.insert(
                id,
                Registration {
                    job: job_id.into(),
                    result: None,
                    waker: None,
                },
            );
            (id, state.demand.take())
        };
        if let Some(demand) = demand {
            demand.wake();
        }
        let _registration = Unregister(self, id);
        let mut until_poll = pin!(until_poll);
        poll_fn(|cx| {
            if cancelled.as_mut().poll(cx).is_ready() {
                return Poll::Ready(DurableJobWaitOutcome::Aborted);
            }
            {
                let mut state = self.state();
                let waiter = state.waiting.get_mut(&id).expect("live registration");
                if let Some(outcome) = waiter.result {
                    return Poll::Ready(outcome);
                }
                waiter.waker = Some(cx.waker().clone());
            }
            until_poll
                .as_mut()
                .poll(cx)
                .map(|()| DurableJobWaitOutcome::TimedOut)
        })
        .await
    }

    pub fn stop(&self) {
        let waiters = {
            let mut state = self.state();
            state.stopped = true;
            let mut wake: Vec<_> = state.driver.take().into_iter().collect();
            wake.extend(state.demand.take());
            for waiter in state.waiting.values_mut() {
                if waiter.result.is_none() {
                    waiter.result = Some(DurableJobWaitOutcome::Aborted);
                    wake.extend(waiter.waker.take());
                }
            }
            wake
        };
        for waker in waiters {
            waker.wake();
        }
    }

    fn notify(&self, notification: DurableJobNotification) {
        if notification.channel != *self.channel {
            return;
        }
        let Some(value) = notification
            .payload
            .and_then(|payload| serde_json::from_str::<serde_json::Value>(&payload).ok())
        else {
            return;
        };
        let Ok(Some(job_id)) = durable_job_wake_identity(&value) else {
            return;
        };
        let waiters = {
            let mut state = self.state();
            if state.stopped {
                return;
            }
            state
                .waiting
                .values_mut()
                .filter_map(|waiter| {
                    if *waiter.job == *job_id && waiter.result.is_none() {
                        waiter.result = Some(DurableJobWaitOutcome::Notified);
                        waiter.waker.take()
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
        };
        for waker in waiters {
            waker.wake();
        }
    }
}

struct Unregister<'a>(&'a DurableJobWaiter, u64);
impl Drop for Unregister<'_> {
    fn drop(&mut self) {
        self.0.state().waiting.remove(&self.1);
    }
}

impl DurableJobListener {
    pub fn channel(&self) -> &str {
        &self.0.channel
    }

    /// Closing is awaited even after read failure. The host is responsible
    /// for admitting the exact matching channel before transferring custody.
    pub async fn run<S: DurableJobNotificationSession>(
        self,
        session: S,
    ) -> Result<(), DurableJobListenerFailure<S::Error>> {
        self.drive_session(session).await
    }

    /// Start lazily on new demand. One open is outstanding at a time. A
    /// failed open suppresses redial until fresh demand after the cooldown;
    /// no retry timer dials on its own. Stop drains an already-started open
    /// and closes any late session before reporting completion.
    pub async fn run_reconnecting<O: DurableJobNotificationSource>(
        self,
        mut source: O,
        retry_cooldown_ms: u64,
        monotonic_ms: impl Fn() -> u64,
        mut observe: impl FnMut(
            DurableJobListenerEvent<O::Error, <O::Session as DurableJobNotificationSession>::Error>,
        ),
    ) -> Result<(), DurableJobListenerFailure<<O::Session as DurableJobNotificationSession>::Error>>
    {
        let mut demand_after = 0;
        let mut retry_at = 0;
        while self
            .wait_for_demand(&mut demand_after, retry_at, &monotonic_ms)
            .await
        {
            match source.open().await {
                Ok(session) => {
                    retry_at = 0;
                    if let Err(failure) = self.drive_session(session).await {
                        if failure.channel_mismatch || failure.close.is_some() {
                            // Never open a successor when custody of the old
                            // connection cannot be confirmed or scope changed.
                            return Err(failure);
                        }
                        if let Some(error) = failure.receive {
                            observe(DurableJobListenerEvent::ReceiveFailed(error));
                        }
                    }
                }
                Err(error) => {
                    retry_at = monotonic_ms().saturating_add(retry_cooldown_ms);
                    observe(DurableJobListenerEvent::OpenFailed(error));
                }
            }
            // Waits issued during the prior attempt were served by that
            // attempt or its polling fallback. They do not autonomously dial.
            demand_after = self.0.state().next_id;
        }
        Ok(())
    }

    async fn wait_for_demand(
        &self,
        demand_after: &mut u64,
        retry_at: u64,
        monotonic_ms: &impl Fn() -> u64,
    ) -> bool {
        poll_fn(|cx| {
            let now = monotonic_ms();
            let mut state = self.0.state();
            if state.stopped {
                return Poll::Ready(false);
            }
            let previous = *demand_after;
            *demand_after = state.next_id;
            if now >= retry_at
                && state
                    .waiting
                    .iter()
                    .any(|(id, wait)| *id >= previous && wait.result.is_none())
            {
                return Poll::Ready(true);
            }
            state.demand = Some(cx.waker().clone());
            Poll::Pending
        })
        .await
    }

    async fn drive_session<S: DurableJobNotificationSession>(
        &self,
        mut session: S,
    ) -> Result<(), DurableJobListenerFailure<S::Error>> {
        let channel_mismatch = session.channel() != self.channel();
        let receive = if channel_mismatch {
            None
        } else {
            loop {
                if self.0.state().stopped {
                    break None;
                }
                let message = {
                    let mut receive = pin!(session.receive());
                    poll_fn(|cx| {
                        {
                            let mut state = self.0.state();
                            if state.stopped {
                                return Poll::Ready(Ok(None));
                            }
                            state.driver = Some(cx.waker().clone());
                        }
                        receive.as_mut().poll(cx)
                    })
                    .await
                };
                match message {
                    Ok(Some(notice)) => self.0.notify(notice),
                    Ok(None) => break None,
                    Err(error) => break Some(error),
                }
            }
        };
        self.0.state().driver.take();
        let close = session.close().await.err();
        if channel_mismatch || receive.is_some() || close.is_some() {
            Err(DurableJobListenerFailure {
                channel_mismatch,
                receive,
                close,
            })
        } else {
            Ok(())
        }
    }
}
