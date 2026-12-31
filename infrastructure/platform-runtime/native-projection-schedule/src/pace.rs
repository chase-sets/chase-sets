//! When a group is looked at again after what became of it last time.
use crate::decide::IDLE_PASS_INTERVAL_MS;

/// What ended one turn of a group.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ended {
    /// A pass applied events, or a recovery completed: there may be more.
    Moved,
    /// One step of a recovery is done and another follows, whose end is what counts.
    Continues,
    /// Nothing is left to do for now.
    Quiet,
    /// Somebody else holds the group or the admission, which is no failure.
    Contended {
        recovering: bool,
    },
    Failed,
    /// An event waits for another projection. In a group of independent sources nothing else
    /// was left to apply.
    Waits,
}

const LONGEST_MS: u64 = 60_000;
/// The longest between two turns of a group with an event that waits, in polls. What it waits
/// for may be done at any moment, and other independent sources go on only with its turns.
const LONGEST_WAIT_POLLS: u64 = 5;

/// How long until the group's next turn. A failing group waits twice as long each time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Pace {
    failures: u32,
}

impl Pace {
    /// `random`: from 0 to 1.
    pub fn after(&mut self, ended: Ended, poll_ms: u64, random: impl FnOnce() -> f64) -> u64 {
        match ended {
            Ended::Moved => {
                self.failures = 0;
                return 0;
            }
            Ended::Continues => return 0,
            Ended::Quiet => self.failures = 0,
            // A failure count from before stands, as nothing was tried.
            Ended::Contended { recovering: false } => {}
            // After a failover every group is here, and each try reads it again. That it was
            // read ends the outage in which its passes failed.
            Ended::Contended { recovering: true } => {
                self.failures = 0;
                return (poll_ms as f64 * (2.0 + 4.0 * random())) as u64;
            }
            Ended::Failed => self.failures = self.failures.saturating_add(1),
            Ended::Waits => {
                self.failures = self.failures.saturating_add(1).min(4);
                let longest = poll_ms.saturating_mul(LONGEST_WAIT_POLLS);
                return longest.min(poll_ms << (self.failures - 1));
            }
        }
        match self.failures {
            0 => poll_ms,
            n => LONGEST_MS.min(poll_ms.saturating_mul(1 << (n - 1).min(6))),
        }
    }
}

/// How long a group may stay quiet after its pass at `at_ms` until the next one is due.
///
/// After a start, or an event that many groups read, passes come one right after another, and
/// a fixed interval would repeat that every time. So each group has a moment of its own in
/// the interval, which only its name decides. The first rest after a start ends there. Every
/// later one ends there or half an interval off, whichever comes last within the interval,
/// so a quiet group has no more passes than with a fixed one.
pub fn rest_ms(name: &str, at_ms: u64, first: bool) -> u64 {
    // FNV-1a: the same in every build and on every host.
    let hash = name.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    });
    let own = hash % IDLE_PASS_INTERVAL_MS;
    let apart = if first {
        IDLE_PASS_INTERVAL_MS
    } else {
        IDLE_PASS_INTERVAL_MS / 2
    };
    IDLE_PASS_INTERVAL_MS - (at_ms + IDLE_PASS_INTERVAL_MS - own) % apart
}

#[cfg(test)]
mod tests {
    use super::*;

    fn after(pace: &mut Pace, ended: Ended) -> u64 {
        pace.after(ended, 1_000, || 0.5)
    }

    #[test]
    fn a_failing_group_waits_twice_as_long_each_time_up_to_a_minute() {
        let mut pace = Pace::default();
        let waits: Vec<_> = (0..9).map(|_| after(&mut pace, Ended::Failed)).collect();
        assert_eq!(
            waits,
            [
                1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000
            ]
        );
        assert_eq!(after(&mut pace, Ended::Quiet), 1_000);
        assert_eq!(after(&mut pace, Ended::Failed), 1_000);
    }

    #[test]
    fn a_group_that_waits_for_another_is_never_away_for_long() {
        let mut pace = Pace::default();
        let waits: Vec<_> = (0..6).map(|_| after(&mut pace, Ended::Waits)).collect();
        assert_eq!(waits, [1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
        // Nor after failures of its own, which count on from what it has.
        for _ in 0..9 {
            after(&mut pace, Ended::Failed);
        }
        assert_eq!(after(&mut pace, Ended::Waits), 5_000);
        assert_eq!(after(&mut pace, Ended::Failed), 16_000);
        assert_eq!(after(&mut pace, Ended::Moved), 0);
        assert_eq!(after(&mut pace, Ended::Waits), 1_000);
    }

    #[test]
    fn contention_is_no_failure() {
        let mut pace = Pace::default();
        let (passing, recovering) = (
            Ended::Contended { recovering: false },
            Ended::Contended { recovering: true },
        );
        for _ in 0..5 {
            assert_eq!(after(&mut pace, passing), 1_000);
        }
        for _ in 0..5 {
            assert_eq!(after(&mut pace, recovering), 4_000);
        }
        after(&mut pace, Ended::Failed);
        after(&mut pace, Ended::Failed);
        assert_eq!(after(&mut pace, passing), 2_000);
        // A recovery that finds the host busy has read the group again.
        assert_eq!(pace.after(recovering, 1_000, || 0.0), 2_000);
        assert_eq!(after(&mut pace, Ended::Failed), 1_000);
    }

    #[test]
    fn the_steps_of_a_recovery_that_fails_again_do_not_shorten_its_wait() {
        let mut pace = Pace::default();
        for wait in [1_000, 2_000, 4_000] {
            assert_eq!(after(&mut pace, Ended::Continues), 0);
            assert_eq!(after(&mut pace, Ended::Failed), wait);
        }
    }

    /// The most of them that fall into any 30 s.
    fn crowd(mut at: Vec<u64>) -> usize {
        at.sort_unstable();
        let within = |from: &u64| {
            at.iter()
                .filter(|ms| (*from..from + 30_000).contains(ms))
                .count()
        };
        at.iter().map(within).max().unwrap()
    }

    #[test]
    fn passes_that_came_together_do_not_come_together_again() {
        let names: Vec<_> = (0..147)
            .map(|i| format!("context-{}.group-{i}", i % 13))
            .collect();
        // One pass at a time: all of them within 30 s of the start.
        let mut at: Vec<u64> = (0..147).map(|i| 1_000 + i * 200).collect();
        assert_eq!(crowd(at.clone()), 147);
        let mut passes = Vec::new();
        for round in 0..4 {
            for (name, at) in names.iter().zip(&mut at) {
                let rest = rest_ms(name, *at, round == 0);
                assert!((1..=IDLE_PASS_INTERVAL_MS).contains(&rest));
                // From the second on, a pass takes its time and the interval holds.
                assert!(round == 0 || rest >= IDLE_PASS_INTERVAL_MS - 200, "{rest}");
                *at += rest + 200;
                passes.push(*at);
            }
        }
        // 15 would be even.
        assert!(crowd(passes.clone()) <= 30, "{}", crowd(passes));

        // An event that all of them handle brings them together, for that once.
        let event = at.iter().max().unwrap() + 40_000;
        let passed = (0..).map(|i| event + i * 200).zip(&names);
        let after: Vec<u64> = passed
            .map(|(at, name)| at + rest_ms(name, at, false))
            .collect();
        assert!(
            after
                .iter()
                .all(|ms| *ms > event + IDLE_PASS_INTERVAL_MS / 2)
        );
        assert!(crowd(after.clone()) <= 45, "{}", crowd(after));
    }

    #[test]
    fn a_groups_own_moment_never_changes() {
        // From the name alone, so that a new build or another host does not move it.
        assert_eq!(
            rest_ms("discovery.discovery-item-detail-projection", 0, true),
            185_623
        );
    }

    #[test]
    fn a_group_that_moved_goes_on_at_once() {
        let mut pace = Pace::default();
        after(&mut pace, Ended::Failed);
        assert_eq!(after(&mut pace, Ended::Moved), 0);
        assert_eq!(after(&mut pace, Ended::Quiet), 1_000);
    }
}
