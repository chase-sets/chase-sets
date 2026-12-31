//! How an import waits for a provider that cannot answer just now (`readProviderPatiently`).
use super::*;
use std::sync::{MutexGuard, PoisonError};
use tokio::time::sleep;

/// The pauses before an address is asked for again, three times at most.
const PAUSES: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(4),
    Duration::from_secs(15),
];
/// A provider that asks for a longer pause is not asked again.
const LONGEST_PAUSE: Duration = Duration::from_secs(30);
/// All pauses of one set together, and of the list of sets while that set is worked on, so that a
/// provider that is down for long fails it.
const MOST: Duration = Duration::from_secs(120);
/// How often a wait renews the claim, and so learns that the job or the worker was stopped.
const STILL: Duration = Duration::from_secs(2);

/// What a set or the job's list of sets has waited so far. A pause may outlast the time a turn may
/// read, so the worker keeps this until the next one. It is gone with the worker, and the next asks as
/// often again.
#[derive(Default)]
pub(super) struct Patience {
    job: String,
    /// The set, or none for the list.
    set: Option<String>,
    waited: Duration,
    /// The addresses that could not be read yet, and how many pauses each had.
    pauses: HashMap<String, usize>,
    /// Nobody is asked before.
    until: Option<Instant>,
}

impl Patience {
    fn new(job: &str, set: Option<&str>) -> Self {
        Self {
            job: job.to_owned(),
            set: set.map(str::to_owned),
            ..Self::default()
        }
    }

    /// When to ask for the address again, or none where what came of it is the answer.
    pub(super) fn after(&mut self, url: &str, unread: Unread, now: Instant) -> Option<Instant> {
        let asked = match unread {
            Unread::Refused(429 | 502..=504 | 520..=524, asked) => asked,
            Unread::Unreached(_) | Unread::Cut(..) => Duration::ZERO,
            _ => return None,
        };
        let had = self.pauses.get(url).copied().unwrap_or_default();
        let pause = asked.max(*PAUSES.get(had)?);
        if pause > LONGEST_PAUSE || self.waited + pause > MOST {
            return None;
        }
        self.pauses.insert(url.to_owned(), had + 1);
        self.waited += pause;
        self.until = Some(now + pause);
        self.until
    }

    pub(super) fn has_read(&mut self, url: &str) {
        self.pauses.remove(url);
    }
}

/// Waits, unless the job or the worker is stopped.
pub(super) async fn wait(claim: &mut Claim<'_, '_>, until: Instant) -> Result<(), Halt> {
    loop {
        claim.check_since(std::time::Instant::now(), Duration::MAX)?;
        claim.renew().await?;
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        sleep(left.min(STILL)).await;
    }
}

impl Imports {
    fn patience(&self) -> MutexGuard<'_, Vec<Patience>> {
        let kept = self.settings.patience.lock();
        kept.unwrap_or_else(PoisonError::into_inner)
    }

    /// Before when nobody is asked for the job.
    fn asked_from(&self, job: &str) -> Option<Instant> {
        let kept = self.patience();
        let of_job = kept.iter().filter(|kept| kept.job == job);
        of_job.filter_map(|kept| kept.until).max()
    }

    /// Waits out a pause that an earlier turn of the job left. The turn ends with it, so the next has
    /// all its time to read.
    pub(super) async fn wait_out(&self, claim: &mut Claim<'_, '_>) -> Result<(), Halt> {
        let until = self.asked_from(&claim.job().id);
        match until.filter(|until| *until > Instant::now()) {
            None => Ok(()),
            Some(until) => {
                wait(claim, until).await?;
                Err(Halt::Pause)
            }
        }
    }

    /// What earlier turns left of the set, or of the list. What another job left is dropped.
    pub(super) fn patience_of(&self, job: &str, set: Option<&str>) -> Patience {
        let mut kept = self.patience();
        kept.retain(|kept| kept.job == job);
        let at = kept.iter().position(|kept| kept.set.as_deref() == set);
        match at {
            Some(at) => kept.swap_remove(at),
            None => Patience::new(job, set),
        }
    }

    pub(super) fn keep_patience(&self, patience: Patience) {
        self.patience().push(patience);
    }

    /// The set has its outcome or the job failed. What comes next has all its time to wait.
    pub(super) fn forget_patience(&self) {
        self.patience().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: Duration = Duration::ZERO;
    const S: Duration = Duration::from_secs(1);

    #[test]
    fn only_what_passes_is_asked_for_again_three_times_at_most() {
        let now = Instant::now();
        for passing in [
            Unread::Refused(429, NONE),
            Unread::Refused(502, NONE),
            Unread::Refused(503, NONE),
            Unread::Refused(504, NONE),
            Unread::Refused(520, NONE),
            Unread::Refused(524, NONE),
            Unread::Unreached(None),
            Unread::Unreached(Some("ECONNREFUSED")),
            Unread::Cut(200, None),
        ] {
            let mut set = Patience::new("job", Some("sv1"));
            let pauses = [1, 4, 15].map(|seconds| Some(now + S * seconds));
            assert_eq!([0; 3].map(|_| set.after("a", passing, now)), pauses);
            assert_eq!(set.after("a", passing, now), None, "{passing:?}");
            assert_eq!(set.after("b", passing, now), Some(now + S));
            // What was read begins anew.
            set.has_read("a");
            assert_eq!(set.after("a", passing, now), Some(now + S));
        }
        for last in [
            Unread::Refused(404, NONE),
            Unread::Refused(408, NONE),
            Unread::Refused(500, S),
            Unread::Refused(519, NONE),
            Unread::Refused(525, NONE),
            Unread::Unasked,
            Unread::Endless,
            Unread::Late,
        ] {
            let mut set = Patience::new("job", Some("sv1"));
            assert_eq!(set.after("a", last, now), None, "{last:?}");
        }
    }

    #[test]
    fn a_provider_has_the_pause_it_asks_for_up_to_30_seconds_and_a_set_120_in_all() {
        let now = Instant::now();
        let busy = |seconds| Unread::Refused(503, S * seconds);
        let mut set = Patience::new("job", Some("sv1"));
        assert_eq!(set.after("a", busy(31), now), None);
        assert_eq!(set.after("a", busy(0), now), Some(now + S));
        assert_eq!(set.after("a", busy(3), now), Some(now + S * 4));
        assert_eq!(set.after("a", busy(30), now), Some(now + S * 30));
        for url in ["b", "c"] {
            assert_eq!(set.after(url, busy(30), now), Some(now + S * 30));
        }
        // 95 seconds are gone.
        assert_eq!(set.after("d", busy(26), now), None);
        assert_eq!(set.after("d", busy(25), now), Some(now + S * 25));
        assert_eq!(set.after("e", busy(0), now), None);
    }
}
