//! How many vectors one process asks Voyage for, whoever is searching: `query-embedding-budget.ts`.

use crate::recent::lock;
use chase_sets_api_mounts::coerce;
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::time::Instant;

pub const MOST: &str = "CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_MAX";
pub const WINDOW: &str = "CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_WINDOW_MS";
pub const DISABLED: &str = "CHASE_SETS_RATE_LIMIT_DISCOVERY_SEARCH_QUERY_EMBEDDING_DISABLED";
pub const ALL_DISABLED: &str = "CHASE_SETS_RATE_LIMITS_DISABLED";
/// `QUERY_EMBEDDING_MAX_CONCURRENT`
const AT_ONCE: usize = 8;
/// Longer than any process runs.
const LONGEST: Duration = Duration::from_secs(10 * 365 * 24 * 60 * 60);

/// `resolveRateLimitRule`
#[derive(Clone, Copy, Debug, PartialEq)]
struct Rule {
    most: f64,
    window: Duration,
    is_off: bool,
}

impl Rule {
    fn from(setting: &impl Fn(&str) -> Option<String>) -> Self {
        let number = |name: &str, usual: f64| {
            let given = setting(name).filter(|text| !text.trim().is_empty());
            given
                .map(|text| coerce::number_of(&text))
                .filter(|number| number.is_finite() && *number > 0.0)
                .unwrap_or(usual)
        };
        let is_on = |name: &str| {
            let text = setting(name).unwrap_or_default();
            ["1", "true", "yes", "on"].contains(&text.trim().to_lowercase().as_str())
        };
        let window = Duration::try_from_secs_f64(number(WINDOW, 60_000.0) / 1_000.0);
        Self {
            most: number(MOST, 60.0),
            window: window.unwrap_or(LONGEST).min(LONGEST),
            is_off: is_on(ALL_DISABLED) || is_on(DISABLED),
        }
    }
}

#[derive(Default)]
struct Counted {
    running: usize,
    begun: u32,
    /// The end of the window they were begun in.
    until: Option<Instant>,
}

pub struct Budget {
    rule: Rule,
    counted: Arc<Mutex<Counted>>,
}

impl Budget {
    pub fn from(setting: &impl Fn(&str) -> Option<String>) -> Self {
        Self {
            rule: Rule::from(setting),
            counted: Arc::default(),
        }
    }

    /// A place for one request, or None at once when none is left. One that is refused for want of a
    /// place does not use up the window.
    pub fn take(&self) -> Option<Place> {
        let mut counted = lock(&self.counted);
        if counted.running >= AT_ONCE {
            return None;
        }
        if !self.rule.is_off {
            let now = Instant::now();
            if counted.until.is_none_or(|until| until <= now) {
                counted.begun = 0;
                counted.until = Some(now + self.rule.window);
            }
            counted.begun = counted.begun.saturating_add(1);
            if f64::from(counted.begun) > self.rule.most {
                return None;
            }
        }
        counted.running += 1;
        Some(Place(self.counted.clone()))
    }
}

/// Given back when it is dropped.
pub struct Place(Arc<Mutex<Counted>>);

impl Drop for Place {
    fn drop(&mut self) {
        lock(&self.0).running -= 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::advance;

    fn with(set: &[(&str, &str)]) -> Budget {
        Budget::from(&|name: &str| {
            let found = set.iter().find(|(key, _)| *key == name);
            found.map(|(_, value)| (*value).to_owned())
        })
    }

    #[tokio::test(start_paused = true)]
    async fn sixty_are_asked_for_in_a_minute() {
        let budget = with(&[]);
        for _ in 0..60 {
            assert!(budget.take().is_some());
        }
        assert!(budget.take().is_none());
        advance(Duration::from_millis(59_999)).await;
        assert!(budget.take().is_none());
        advance(Duration::from_millis(1)).await;
        assert!(budget.take().is_some());
    }

    #[tokio::test(start_paused = true)]
    async fn eight_are_asked_for_at_once_and_a_refused_one_does_not_count() {
        let budget = with(&[(MOST, "9")]);
        let mut places: Vec<_> = (0..8).map(|_| budget.take().unwrap()).collect();
        for _ in 0..5 {
            assert!(budget.take().is_none());
        }
        places.pop();
        assert!(budget.take().is_some());
        assert!(budget.take().is_none(), "the ninth was the last");
    }

    #[test]
    fn the_rule_is_read_as_the_typescript_reads_it() {
        let usual = Rule {
            most: 60.0,
            window: Duration::from_secs(60),
            is_off: false,
        };
        let rule = |set: &[(&str, &str)]| with(set).rule;
        for unread in ["", " ", "0", "-1", "many", "Infinity"] {
            assert_eq!(rule(&[(MOST, unread), (WINDOW, unread)]), usual, "{unread}");
        }
        assert_eq!(rule(&[(MOST, " 2.5 ")]).most, 2.5);
        assert_eq!(rule(&[(WINDOW, "1e3")]).window, Duration::from_secs(1));
        assert_eq!(rule(&[(WINDOW, "1e300")]).window, LONGEST);
        for (name, value, is_off) in [
            (DISABLED, "TRUE", true),
            (ALL_DISABLED, " on ", true),
            (DISABLED, "off", false),
        ] {
            assert_eq!(rule(&[(name, value)]).is_off, is_off, "{name}");
        }
    }
}
