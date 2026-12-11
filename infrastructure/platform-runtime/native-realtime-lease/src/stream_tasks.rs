//! Host-owned shutdown for stream replay and lease reconciliation.
use crate::realtime_stream_lease::{
    LeaseSession,
    lifecycle::{Admission, ControlPool, LeaseRequest, RenewalTimer, Report, handoff},
};
use std::{future::Future, io};
use tokio::{
    runtime::Handle,
    sync::watch,
    task::{JoinError, JoinHandle},
};

#[derive(Clone, Copy, Default)]
struct State {
    closed: bool,
    running: usize,
}

#[derive(Clone)]
pub struct StreamTasks(watch::Sender<State>);

impl Default for StreamTasks {
    fn default() -> Self {
        Self(watch::Sender::new(State::default()))
    }
}

struct Running(watch::Sender<State>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.send_modify(|state| state.running -= 1);
    }
}

pub struct Shutdown(watch::Receiver<State>);

impl Shutdown {
    pub async fn wait(mut self) {
        let _ = self.0.wait_for(|state| state.closed).await;
    }
}

/// Observes the keeper. Dropping this handle never aborts reconciliation.
pub struct Receipt<T>(JoinHandle<T>);

impl<T> Receipt<T> {
    pub async fn wait(self) -> Result<T, JoinError> {
        self.0.await
    }
}

impl StreamTasks {
    /// The same atomic state gates admission and accounts for accepted tasks.
    fn admit(&self) -> io::Result<Running> {
        let accepted = self.0.send_if_modified(|state| {
            if state.closed {
                return false;
            }
            state.running += 1;
            true
        });
        if accepted {
            Ok(Running(self.0.clone()))
        } else {
            Err(io::Error::other("stream host is closing"))
        }
    }

    /// Refuse further work and notify accepted tasks, including ones which
    /// were admitted but have not been polled yet.
    pub fn close(&self) {
        self.0.send_if_modified(|state| {
            let changed = !state.closed;
            state.closed = true;
            changed
        });
    }

    /// Keep the runtime alive until this finishes. The caller sets the
    /// enclosing shutdown deadline and bounds its DB operations.
    pub async fn drain(&self) {
        self.close();
        let _ = self
            .0
            .subscribe()
            .wait_for(|state| state.running == 0)
            .await;
    }

    /// Pass the shutdown signal to the lease lifecycle; never race the keeper
    /// itself against shutdown because a commit or release may be in flight.
    pub fn spawn_keeper<F, T>(
        &self,
        task: impl FnOnce(Shutdown) -> F + Send + 'static,
    ) -> io::Result<Receipt<T>>
    where
        F: Future<Output = T> + Send + 'static,
        T: Send + 'static,
    {
        let runtime = Handle::try_current().map_err(io::Error::other)?;
        let running = self.admit()?;
        let shutdown = Shutdown(self.0.subscribe());
        Ok(Receipt(runtime.spawn(async move {
            let _running = running;
            task(shutdown).await
        })))
    }

    /// Start reconciliation in a host-owned task before awaiting admission.
    /// A cancelled admission closes custody, not the task: even a late
    /// COMMIT must be reconciled. Observe the final report here even when
    /// the HTTP caller drops its receipt.
    pub async fn admit_lease<P, E>(
        &self,
        pool: P,
        request: LeaseRequest,
        timer: impl RenewalTimer + 'static,
        on_renewal_error: impl FnMut(&E) + Send + 'static,
        on_report: impl FnOnce(&Report<E>) + Send + 'static,
    ) -> io::Result<(Admission, Receipt<Report<E>>)>
    where
        P: ControlPool<Session: LeaseSession<Error = E>> + 'static,
        E: Send + 'static,
    {
        let (waiter, keeper) = handoff();
        let receipt = self.spawn_keeper(|shutdown| async move {
            let report = keeper
                .run(pool, request, timer, shutdown.wait(), on_renewal_error)
                .await;
            on_report(&report);
            report
        })?;
        Ok((waiter.wait().await, receipt))
    }

    /// A replay read may be cancelled. The host's read port must drain or
    /// discard any DB session that cannot be reused after cancellation.
    pub fn spawn_replay(&self, task: impl Future<Output = ()> + Send + 'static) -> io::Result<()> {
        self.spawn_keeper(|shutdown| async move {
            tokio::select! {
                biased;
                () = shutdown.wait() => {}
                () = task => {}
            }
        })
        .map(drop)
    }
}

#[cfg(test)]
#[path = "stream_tasks_tests.rs"]
mod tests;
