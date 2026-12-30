//! The time one leased call may take. A pass that reaches its end stops where it is:
//! the events it finished stand, the one that was running rolls back, and the group's
//! next pass goes on from there. So a slow group costs its own turn, never the host.
//!
//! Of the time left when a pass begins, a page's events may start in the first
//! quarter. One that is then still running ends at half, unless it is the page's
//! first; its page rolls back and the page's events run one by one, starting until
//! three quarters. The first event of a page, and one that runs alone, has until the
//! end. Every statement carries a timeout that ends it there, so a wait for another
//! session's lock ends there too.
use super::Error;
use std::cell::Cell;
use std::future::Future;
use std::time::{Duration, Instant};

/// What a statement gets at least that ends a transaction or records what was done.
const CLOSING: Duration = Duration::from_secs(2);
/// How long after its end a call may take to roll back and give its lease back. One
/// that takes longer cannot say how its transaction ended.
const GRACE: Duration = Duration::from_secs(5);

pub(crate) struct Clock {
    started: Instant,
    end: Instant,
    /// How far a statement's timeout may be from the time that is left, so that an
    /// ordinary pass never sets one again.
    slack: Duration,
    /// When the pass that runs now began: a recovery step runs several.
    began: Cell<Instant>,
    /// When the events that run now must end. None between their transactions.
    limit: Cell<Option<Instant>>,
    /// The open transaction's own statement timeout, and the one it has now.
    configured: Cell<Duration>,
    timeout: Cell<Duration>,
}

impl Clock {
    pub(super) fn new(length: Duration) -> Self {
        let now = Instant::now();
        Self {
            started: now,
            end: now + length,
            slack: (length / 40).min(Duration::from_secs(1)),
            began: Cell::new(now),
            limit: Cell::new(None),
            configured: Cell::new(Duration::ZERO),
            timeout: Cell::new(Duration::ZERO),
        }
    }

    pub(super) fn begin_pass(&self) {
        self.began.set(Instant::now());
        self.limit.set(None);
    }

    fn quarters(&self, count: u32) -> Instant {
        let began = self.began.get();
        began + self.end.saturating_duration_since(began) * count / 4
    }

    /// Whether another event may start, in the open page or alone.
    pub(super) fn may_start(&self, shared_page: bool) -> bool {
        let starts = Instant::now() < self.quarters(if shared_page { 1 } else { 3 });
        if starts && shared_page {
            self.limit.set(Some(self.quarters(2)));
        }
        starts
    }

    pub(super) fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// The transaction that opens now applies events. It does not open once the time is
    /// over, as when the reads before it took all of it: the pass then reports that
    /// instead of beginning an event it could only roll back.
    pub(super) fn applying(&self) -> Result<(), Error> {
        self.limit.set(Some(self.end));
        self.check()
    }

    /// No transaction is open.
    pub(super) fn closed(&self) {
        self.limit.set(None);
    }

    /// Refuses the next step of an event whose time is over.
    pub(super) fn check(&self) -> Result<(), Error> {
        match self.limit.get() {
            Some(limit) if Instant::now() >= limit => Err(Error::Overrun),
            _ => Ok(()),
        }
    }

    pub(super) fn over(&self) -> bool {
        Instant::now() >= self.end
    }

    /// What a failure is: the time's, when it came as the time ran out. A handler's
    /// own rejection, a lost lease and an unconfirmed end stay what they are. A database's
    /// answer to a handler is such a rejection unless its SQLSTATE asks for another try,
    /// so what is taken for the time's here is tried again in any case.
    pub(super) fn fault(&self, error: Error) -> Error {
        let ends = self.limit.get().unwrap_or(self.end);
        match error {
            Error::Handler | Error::Identity | Error::Lease | Error::Drain => error,
            _ if Instant::now() + self.slack >= ends => Error::Overrun,
            _ => error,
        }
    }

    /// The time left of the whole call, for a wait on another session than the
    /// target's: one that is cut off is of no use to the events after it.
    pub(super) fn rest(&self) -> Duration {
        self.end.saturating_duration_since(Instant::now())
    }

    /// Refuses work that no statement timeout ends, unless `needed` is left of the call.
    pub(super) fn time_for(&self, needed: Duration) -> Result<(), Error> {
        if self.rest() < needed {
            return Err(Error::Overrun);
        }
        Ok(())
    }

    /// What `work` returns outside any transaction, where no timeout ends it.
    /// `Overrun` leaves its session unusable.
    pub(crate) async fn read<T>(&self, work: impl Future<Output = T>) -> Result<T, Error> {
        let answer = tokio::time::timeout(self.left(), work).await;
        answer.map_err(|_| Error::Overrun)
    }

    /// How long the next step may take.
    fn left(&self) -> Duration {
        let now = Instant::now();
        match self.limit.get() {
            Some(limit) => limit.saturating_duration_since(now),
            None => self.end.saturating_duration_since(now).max(CLOSING),
        }
    }

    /// The statement timeout to open a transaction with, when less than `configured`
    /// is left.
    pub(super) fn opening(&self, configured: Duration) -> Option<Duration> {
        self.bounded(configured);
        self.shorten()
    }

    /// The open transaction's statement timeout was set to `configured`.
    pub(super) fn bounded(&self, configured: Duration) {
        self.configured.set(configured);
        self.timeout.set(configured);
    }

    /// The timeout to set ahead of the open transaction's next statement, when the
    /// one it has no longer fits the time left.
    pub(super) fn shorten(&self) -> Option<Duration> {
        let fits = self.left().min(self.configured.get());
        if fits.abs_diff(self.timeout.get()) <= self.slack {
            return None;
        }
        self.timeout.set(fits);
        Some(fits)
    }

    /// When a call that has not ended by itself is given up.
    pub(super) fn backstop(&self) -> tokio::time::Instant {
        (self.end + GRACE).into()
    }
}

/// `shorten`'s statement. Zero would mean no timeout at all.
pub(super) fn statement(timeout: Duration) -> String {
    format!("SET LOCAL statement_timeout={}", timeout.as_millis().max(1))
}

#[cfg(test)]
#[path = "clock_tests.rs"]
mod tests;
