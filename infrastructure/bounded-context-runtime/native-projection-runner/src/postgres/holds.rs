//! What a host is told of how long a transaction of a projection or reaction held its context's
//! append lock, for its metrics: `recordEventStoreAppendAdvisoryLockHold` of the incumbent's
//! projection transactions. A job's or a request's append is not told, as there.
use crate::Replay;
use std::{
    sync::OnceLock,
    time::{Duration, Instant},
};

static WATCHER: OnceLock<fn(Hold)> = OnceLock::new();

/// One of them, which has ended.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Hold {
    /// `committed`, `rolled_back`, or `released` when nobody knows how it ended.
    pub outcome: &'static str,
    /// `reaction` or `projection`.
    pub holder: &'static str,
    pub target: &'static str,
    pub source: &'static str,
    pub projection: &'static str,
    pub subscription: &'static str,
    pub took: Duration,
}

/// Calls this after each one. A process has one watcher, the first.
pub fn watch(watcher: fn(Hold)) {
    let _ = WATCHER.set(watcher);
}

/// The open transaction's hold, which ends with it, also when that is given up.
pub(super) struct Held {
    replay: Replay,
    holder: &'static str,
    since: OnceLock<Instant>,
}

impl Held {
    pub(super) fn new(replay: Replay, is_reaction: bool) -> Self {
        Self {
            replay,
            holder: if is_reaction {
                "reaction"
            } else {
                "projection"
            },
            since: OnceLock::new(),
        }
    }

    /// Where the first append of the transaction says when it has the lock. It is said at once, so a
    /// handler that is given up while it appends has said it too.
    pub(super) fn since(&self) -> &OnceLock<Instant> {
        &self.since
    }

    pub(super) fn ended(&mut self, outcome: &'static str) {
        let Some(since) = self.since.take() else {
            return;
        };
        if let Some(watcher) = WATCHER.get() {
            watcher(Hold {
                outcome,
                holder: self.holder,
                target: self.replay.target,
                source: self.replay.source,
                projection: self.replay.projection,
                subscription: self.replay.subscription,
                took: since.elapsed(),
            });
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        self.ended("released");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Cascades;
    use std::{
        num::{NonZeroU32, NonZeroUsize},
        sync::Mutex,
    };

    #[test]
    fn a_host_is_told_once_of_each_hold_and_of_no_transaction_without_one() {
        static TOLD: Mutex<Vec<Hold>> = Mutex::new(Vec::new());
        watch(|one| TOLD.lock().unwrap().push(one));
        let replay = Replay {
            subscription: "target.a-test-of-holds",
            projection: "a-test-of-holds",
            source: "source",
            target: "target",
            version: 1,
            revision: 1,
            checkpoint: "a-test-of-holds:source:v1",
            lease: "projection-group:target.a-test-of-holds",
            event_types: &["a.b.c"],
            checkpoint_stride: NonZeroUsize::MIN,
            cascades: Cascades::Disabled,
            statement_seconds: NonZeroU32::MIN,
            idle_transaction_seconds: NonZeroU32::MIN,
            transaction_seconds: None,
            pass_timeout: Duration::from_secs(1),
            rejected: "rejected",
            interrupted: "interrupted",
        };
        let mut held = Held::new(replay, true);
        held.ended("committed");
        let first = Instant::now();
        let took = |held: &Held, at| *held.since().get_or_init(|| at);
        assert_eq!(took(&held, first), first);
        // A second append has the lock already.
        assert_eq!(took(&held, first + Duration::from_secs(60)), first);
        held.ended("committed");
        held.ended("rolled_back");
        took(&held, Instant::now());
        drop(held);
        let mut other = Held::new(replay, false);
        took(&other, Instant::now());
        other.ended("rolled_back");
        drop(other);
        let told = TOLD.lock().unwrap();
        let mine = told
            .iter()
            .filter(|one| one.projection == "a-test-of-holds");
        let mine: Vec<_> = mine.map(|one| (one.holder, one.outcome)).collect();
        assert_eq!(
            mine,
            [
                ("reaction", "committed"),
                ("reaction", "released"),
                ("projection", "rolled_back")
            ]
        );
        assert!(told.iter().all(|one| one.took < Duration::from_secs(60)));
    }
}
