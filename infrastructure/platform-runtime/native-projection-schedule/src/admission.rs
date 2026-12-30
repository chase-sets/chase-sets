//! One pass at a time across every worker: the lease that the TypeScript worker's
//! `createHostAdmission` takes, under the same name and the worker's own id. The host
//! takes it for its passes, recovery steps and jobs; the worker takes it only to start
//! or restart the host.
use crate::places::Places;
use std::future::Future;
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::{Instant, sleep, timeout_at};

/// Outlives the longest pass whose renewals fail.
pub const TTL_MS: u64 = 90_000;
const RENEW: Duration = Duration::from_secs(10);
/// The longest a pass waits behind this host's others and another worker's. With a pass of
/// 75 s the answer still comes within the 160 s the worker waits, unless the control plane
/// takes many seconds for each of the lease's statements.
/// A wait that ends here without a turn keeps its place.
const TURN_WAIT: Duration = Duration::from_secs(45);
/// Past this a wait takes the lease that a waiting start does, so that the others' passes
/// hold back once the one under way has ended. A start, which tries for it every 2 s, is
/// ahead of that while two workers share the admission.
const HOLD_BACK: Duration = Duration::from_secs(3);
const HOLD_BACK_TTL_MS: u64 = 10_000;

/// How soon it is looked again whether another worker still has the lease. One with many
/// passes to run leaves it free for some 10 ms between two of them, so a wait looks that
/// often at first, and less the longer the same pass goes on.
fn look_again(held_for: Duration) -> Duration {
    (held_for / 10).clamp(Duration::from_millis(10), Duration::from_millis(250))
}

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
    /// None while no other owner holds either lease, else a number that changes when the
    /// holder does.
    fn held_by_other(
        &self,
        names: [&str; 2],
        owner: &str,
    ) -> impl Future<Output = Result<Option<i64>, Self::Error>>;
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admitted<T> {
    Ran(T),
    /// Another worker's passes or start, or this host's own passes, took too long.
    Elsewhere,
    /// The lease could not be read, so nothing ran.
    Unread,
    /// The host stops, and nothing begins any more.
    Stopped,
}

/// Why a wait for the lease ended without it.
enum Ended {
    Elsewhere,
    Unread,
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
        let until = Instant::now() + TURN_WAIT;
        let turn = tokio::select! {
            biased;
            Ok(_) = stopping.wait_for(|stopped| *stopped) => return Admitted::Stopped,
            turn = timeout_at(until, self.places.turn(asker)) => turn,
        };
        let Ok(turn) = turn else {
            return Admitted::Elsewhere;
        };
        // Whoever has this host's turn keeps it until the lease is free: no other pass of this
        // host could run, and which of them asked in that moment would be left to chance.
        let mut marker = None;
        let held = self.wait(until, &mut marker).await;
        if let Some(marker) = marker {
            let _ = self.leases.release(marker).await;
        }
        let held = match held {
            Ok(held) => held,
            Err(Ended::Elsewhere) => return Admitted::Elsewhere,
            Err(Ended::Unread) => return Admitted::Unread,
            Err(Ended::Stopped) => return Admitted::Stopped,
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

    /// Waits until no other worker passes or starts, and takes the lease. `marker` is what
    /// holds the others back, to be given up whatever comes of it.
    async fn wait(&self, until: Instant, marker: &mut Option<L::Held>) -> Result<L::Held, Ended> {
        let names = [self.name.as_str(), self.waiting.as_str()];
        let (mut holder, mut since) = (None, Instant::now());
        let mut hold_back = since + HOLD_BACK;
        loop {
            // A probe that cannot answer does not hold passes back.
            let other = self.leases.held_by_other(names, &self.owner).await;
            let other = other.unwrap_or(None);
            if other.is_none() {
                match self.leases.acquire(&self.name, &self.owner, TTL_MS).await {
                    Ok(Some(held)) => return Ok(held),
                    Ok(None) => {}
                    Err(_) => return Err(Ended::Unread),
                }
            }
            let now = Instant::now();
            if *self.stopping.borrow() {
                return Err(Ended::Stopped);
            }
            if now >= until {
                return Err(Ended::Elsewhere);
            }
            if other != holder {
                (holder, since) = (other, now);
            }
            if now >= hold_back {
                hold_back = now + HOLD_BACK;
                // Taken again, it lasts longer. Another worker's stays with that one.
                let taken = self
                    .leases
                    .acquire(&self.waiting, &self.owner, HOLD_BACK_TTL_MS);
                if let Ok(Some(taken)) = taken.await {
                    *marker = Some(taken);
                }
            }
            sleep(look_again(since.elapsed())).await;
        }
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
