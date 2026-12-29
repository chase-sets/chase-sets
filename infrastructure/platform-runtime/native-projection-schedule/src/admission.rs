//! One pass at a time across every worker: the lease that the TypeScript worker's
//! `createHostAdmission` takes, under the same name and the worker's own id. The host
//! takes it for its passes, recovery steps and jobs; the worker takes it only to start
//! or restart the host.
use crate::places::Places;
use std::future::Future;
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{sleep, timeout};

/// Outlives the longest pass whose renewals fail.
pub const TTL_MS: u64 = 90_000;
const RENEW: Duration = Duration::from_secs(10);
/// The longest a pass waits behind this host's others. With the lease's statements and a
/// pass of 75 s the answer still comes within the 160 s the worker waits. A wait that ends
/// here without a turn keeps its place.
const TURN_WAIT: Duration = Duration::from_secs(45);

/// The control plane's leases, one short statement each.
pub trait Leases {
    type Held;
    type Error;
    /// None: another owner holds it.
    fn acquire(
        &self,
        name: &str,
        owner: &str,
        ttl_ms: u64,
    ) -> impl Future<Output = Result<Option<Self::Held>, Self::Error>>;
    /// False: it is no longer held.
    fn renew(
        &self,
        held: &Self::Held,
        ttl_ms: u64,
    ) -> impl Future<Output = Result<bool, Self::Error>>;
    fn release(&self, held: Self::Held) -> impl Future<Output = Result<(), Self::Error>>;
    fn held_by_other(
        &self,
        name: &str,
        owner: &str,
    ) -> impl Future<Output = Result<bool, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admitted<T> {
    Ran(T),
    /// Another worker holds the admission or waits for it, or this host's own passes
    /// took too long.
    Elsewhere,
    /// The lease could not be read, so nothing ran.
    Unread,
    /// The host stops, and nothing begins any more.
    Stopped,
}

pub struct Admission<'a, L> {
    leases: &'a L,
    owner: String,
    name: String,
    waiting: String,
    places: Places,
    stopping: watch::Receiver<bool>,
}

impl<'a, L: Leases> Admission<'a, L> {
    /// `runner`: the category projection's runner name, which both leases carry.
    /// `stopping`: true once the host stops, for good.
    pub fn new(
        leases: &'a L,
        owner: String,
        runner: &str,
        stopping: watch::Receiver<bool>,
    ) -> Self {
        Self {
            leases,
            owner,
            name: format!("projection-host-admission:{runner}"),
            waiting: format!("projection-host-admission-wait:{runner}"),
            places: Places::default(),
            stopping,
        }
    }

    /// Where the schedule says which of its groups will ask.
    pub fn places(&self) -> &Places {
        &self.places
    }

    /// Runs `work` while holding the admission. `work` is dropped unpolled when it is not
    /// admitted, and always finishes when it is, even if the lease is lost or the host
    /// stops meanwhile: the group's own lease is what protects its rows. `asker` names the
    /// group or job, which is ahead of every later one until it has been admitted.
    pub async fn pass<T>(&self, asker: &str, work: impl Future<Output = T>) -> Admitted<T> {
        let mut stopping = self.stopping.clone();
        let turn = tokio::select! {
            biased;
            Ok(_) = stopping.wait_for(|stopped| *stopped) => return Admitted::Stopped,
            turn = timeout(TURN_WAIT, self.places.turn(asker)) => turn,
        };
        let Ok(turn) = turn else {
            return Admitted::Elsewhere;
        };
        // A probe that cannot answer does not hold passes back.
        if let Ok(true) = self.leases.held_by_other(&self.waiting, &self.owner).await {
            return Admitted::Elsewhere;
        }
        let held = match self.leases.acquire(&self.name, &self.owner, TTL_MS).await {
            Ok(Some(held)) => held,
            Ok(None) => return Admitted::Elsewhere,
            Err(_) => return Admitted::Unread,
        };
        turn.served();
        // Not cut off before, so that the lease is known and can be given back.
        if *self.stopping.borrow() {
            let _ = self.leases.release(held).await;
            return Admitted::Stopped;
        }
        let done = tokio::select! {
            biased;
            done = work => done,
            () = self.renewing(&held) => unreachable!("renewals end with the pass"),
        };
        // One that cannot be given back is free once it expires.
        let _ = self.leases.release(held).await;
        Admitted::Ran(done)
    }

    /// Never ends by itself.
    async fn renewing(&self, held: &L::Held) {
        loop {
            sleep(RENEW).await;
            // A failed renewal is tried again; the lease covers the gap.
            if let Ok(false) = self.leases.renew(held, TTL_MS).await {
                break;
            }
        }
        std::future::pending().await
    }
}
#[cfg(test)]
#[path = "admission_tests.rs"]
mod tests;
