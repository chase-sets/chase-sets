//! The reads that give up at a time of their own, however long the host's other reads wait:
//! `CRITICAL_READ_CONSISTENCY_ROUTE_TUNING`.

use crate::Patience;
use serde_json::Value;
use std::{sync::LazyLock, time::Duration};

/// Each with its path, as the TypeScript API writes it, and its limits. `native-route-waits.test.ts`
/// writes this, and fails when it no longer says the same.
static TUNED: LazyLock<Vec<Tuned>> = LazyLock::new(|| {
    let said = serde_json::from_str(include_str!("../route-waits.json")).unwrap_or(Value::Null);
    let tuned = said
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Tuned::from);
    tuned.collect()
});

#[derive(Clone, Debug, Eq, PartialEq)]
struct Tuned {
    /// `/api/settlement/payouts/:id`
    path: String,
    timeout: Duration,
    poll: Duration,
}

impl Tuned {
    fn from(said: &Value) -> Option<Self> {
        let ms = |name| said.get(name)?.as_u64().map(Duration::from_millis);
        Some(Self {
            path: said.get("path")?.as_str()?.to_owned(),
            timeout: ms("timeoutMs")?,
            poll: ms("pollIntervalMs")?,
        })
    }

    /// Its `:id` stands for any one part of a path, so for a fixed one of a rule's too.
    fn takes(&self, rule: &str) -> bool {
        let (mut own, mut given) = (self.path.split('/'), rule.split('/'));
        loop {
            match (own.next(), given.next()) {
                (None, None) => return true,
                (Some(own), Some(given)) if own == given || own.starts_with(':') => {}
                _ => return false,
            }
        }
    }
}

/// The longest path wins, as in `resolveRouteTuningForRequest`, and of two equal ones the first.
fn tuned<'a>(all: &'a [Tuned], rule: &str) -> Option<&'a Tuned> {
    let taking = all.iter().rev().filter(|one| one.takes(rule));
    taking.max_by_key(|one| one.path.len())
}

impl Patience {
    /// The same with the limits of the route, if it has its own. `rule` is the path of its rule.
    pub(crate) fn of(self, rule: &str) -> Self {
        tuned(&TUNED, rule).map_or(self, |own| Self {
            timeout: own.timeout,
            poll: own.poll,
            ..self
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const HOST: Patience = Patience {
        timeout: Duration::from_millis(2_500),
        poll: Duration::from_millis(75),
        handled_events_only: true,
    };

    #[test]
    fn a_route_with_limits_of_its_own_keeps_them() {
        let own = Patience {
            timeout: Duration::from_millis(900),
            poll: Duration::from_millis(50),
            ..HOST
        };
        for (rule, expected) in [
            ("/api/marketplace/account/cart", own),
            (
                "/api/marketplace/account/checkout-sessions/{sessionId}",
                own,
            ),
            ("/api/settlement/payouts/{id}", own),
            ("/api/settlement/payouts/quick-amounts", own),
            ("/api/public-presence/admin/waitlist", own),
            ("/api/settlement/payouts", HOST),
            ("/api/settlement/payouts/{id}/timeline", HOST),
            ("/api/marketplace/account/cart/delivered-quote", HOST),
            ("/api/public-presence/waitlist", HOST),
            ("/api/marketplace/account/{id}", HOST),
        ] {
            assert_eq!(HOST.of(rule), expected, "{rule}");
        }
    }

    #[test]
    fn the_longest_path_wins_and_then_the_first() {
        let named = |path: &str, timeout| Tuned {
            path: path.into(),
            timeout: Duration::from_millis(timeout),
            poll: Duration::from_millis(1),
        };
        let all = [
            named("/api/a/:b", 1),
            named("/api/a/:id", 2),
            named("/api/a/:no", 3),
            named("/api/a/plain", 4),
        ];
        let limit = |rule| tuned(&all, rule).map(|one| one.timeout.as_millis());
        assert_eq!(limit("/api/a/{id}"), Some(2));
        assert_eq!(limit("/api/a/plain"), Some(4));
        assert_eq!(limit("/api/a"), None);
    }

    #[test]
    fn every_entry_of_the_list_is_read() {
        let said: Value = serde_json::from_str(include_str!("../route-waits.json")).unwrap();
        assert_eq!(said.as_array().map(Vec::len), Some(TUNED.len()));
        assert!(!TUNED.is_empty());
    }
}
