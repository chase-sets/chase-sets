//! What is counted of a cart that was asked whether it can be checked out: that it had lines nobody can
//! send yet, and what its buyer decided about a cheaper Listing. `cart-readiness-observability.ts`.
//! And that a guest's cart could not be taken into an account's.
//! No label says whose cart it was or what is in it.

use crate::readiness::{CONTRACT, Snapshot};
use opentelemetry::{KeyValue, global, metrics::Counter};

/// Whose cart it is, as `cartReadinessActorMode` says.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Actor {
    Guest,
    SignedIn,
}

type Labels = [(&'static str, &'static str); 21];

#[derive(Clone)]
pub struct Signals(Counter<u64>);

impl Signals {
    pub fn for_service() -> Self {
        let meter = global::meter("@chase-sets/observability");
        let events = meter.u64_counter("chase_sets_checkout_observability_events_total");
        Self(events.build())
    }

    /// `recordCartReadinessObservability`
    pub fn judged(&self, snapshot: &Snapshot, actor: Actor) {
        for labels in events(snapshot, actor) {
            self.count(labels);
        }
    }

    /// The buyer goes on with both carts.
    pub fn unmerged(&self, actor: Actor) {
        self.count(unmerged(actor));
    }

    fn count(&self, labels: Labels) {
        let labels = labels.map(|(name, value)| KeyValue::new(name, value));
        self.0.add(1, &labels);
    }
}

impl Actor {
    fn mode(self) -> &'static str {
        match self {
            Self::Guest => "guest",
            Self::SignedIn => "signed-in",
        }
    }
}

fn unmerged(actor: Actor) -> Labels {
    const NONE: &str = "none";
    [
        ("context", "checkout"),
        ("event_name", "checkout.entry.cart_merge_best_effort_failed"),
        ("telemetry_class", "checkout-entry"),
        ("alert_class", "event-only"),
        ("entry_source", "cart"),
        ("actor_mode", actor.mode()),
        ("scenario_state", "reconciliation"),
        ("visible_state", "entry-continues"),
        ("side_effect_status", "merge-failed"),
        ("operator_signal_required", "false"),
        ("readiness_contract", NONE),
        ("readiness_snapshot_state", NONE),
        ("source_revision_state", NONE),
        ("fresh_write_receipt_presence", NONE),
        ("support_reference_present", "false"),
        ("performance_budget_id", NONE),
        ("provider_category", NONE),
        ("risk_category", NONE),
        ("downstream_status", NONE),
        ("capability_decision", NONE),
        ("fresh_state_scan_result", NONE),
    ]
}

fn events(snapshot: &Snapshot, actor: Actor) -> Vec<Labels> {
    let is_blocked = snapshot.status == "blocked";
    let unassigned = snapshot.has_unassigned.then(|| {
        let (scenario, visible) = if is_blocked {
            ("blocked", "cart-readiness-blocked-visible")
        } else {
            ("unassigned-fulfillment", "cart-readiness-recovery-visible")
        };
        let event = Event {
            name: "checkout.readiness.unassigned_fulfillment",
            alert: "support-alert",
            needs_operator: "true",
            scenario,
            visible,
            capability: "blocked",
        };
        event.labels(snapshot, actor)
    });
    let decided = match snapshot.decision {
        "accepted" => Some("optimization-accepted"),
        "declined" => Some("optimization-declined"),
        _ => None,
    };
    let decided = decided.map(|scenario| {
        let event = Event {
            name: "checkout.readiness.optimization_decision",
            alert: "event-only",
            needs_operator: "false",
            scenario,
            visible: "cart-readiness-optimization-visible",
            capability: "enabled",
        };
        event.labels(snapshot, actor)
    });
    unassigned.into_iter().chain(decided).collect()
}

/// What `checkoutObservabilityProfiles` says of an event, and what is particular to one.
struct Event {
    name: &'static str,
    alert: &'static str,
    needs_operator: &'static str,
    scenario: &'static str,
    visible: &'static str,
    capability: &'static str,
}

impl Event {
    /// `checkoutObservabilityEventAttributes`
    fn labels(&self, snapshot: &Snapshot, actor: Actor) -> Labels {
        [
            ("context", "checkout"),
            ("event_name", self.name),
            ("telemetry_class", "readiness"),
            ("alert_class", self.alert),
            ("entry_source", "buy-cart-readiness"),
            ("actor_mode", actor.mode()),
            ("scenario_state", self.scenario),
            ("visible_state", self.visible),
            ("side_effect_status", "not-attempted"),
            ("operator_signal_required", self.needs_operator),
            ("readiness_contract", CONTRACT),
            ("readiness_snapshot_state", snapshot.status),
            ("source_revision_state", "current"),
            ("fresh_write_receipt_presence", "not-provided"),
            (
                "support_reference_present",
                if snapshot.has_groups { "true" } else { "false" },
            ),
            ("performance_budget_id", "buy-cart-readiness-evaluation"),
            ("provider_category", "fulfillment"),
            ("risk_category", "none"),
            ("downstream_status", "not-started"),
            ("capability_decision", self.capability),
            ("fresh_state_scan_result", "not-applicable"),
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::readiness::{Decisions, snapshot};

    fn of<'a>(labels: &'a Labels, name: &str) -> &'a str {
        labels.iter().find(|(label, _)| *label == name).unwrap().1
    }

    #[test]
    fn a_cart_that_is_not_taken_over_is_counted_with_the_same_labels() {
        let odd = Snapshot {
            decision: "declined",
            ..snapshot(&[], &Decisions::default(), None).unwrap()
        };
        let names = |labels: &Labels| labels.map(|(name, _)| name);
        let told = unmerged(Actor::Guest);
        assert_eq!(names(&told), names(&events(&odd, Actor::Guest)[0]));
        assert_eq!(of(&told, "actor_mode"), "guest");
    }

    #[test]
    fn a_cart_is_counted_only_where_something_stands_out() {
        let empty = snapshot(&[], &Decisions::default(), None).unwrap();
        assert!(events(&empty, Actor::Guest).is_empty());
        let odd = Snapshot {
            has_unassigned: true,
            decision: "declined",
            ..empty
        };
        let told = events(&odd, Actor::Guest);
        let shown = told.iter().map(|labels| {
            [
                "event_name",
                "scenario_state",
                "visible_state",
                "actor_mode",
            ]
            .map(|name| of(labels, name))
        });
        assert_eq!(
            shown.collect::<Vec<_>>(),
            [
                [
                    "checkout.readiness.unassigned_fulfillment",
                    "blocked",
                    "cart-readiness-blocked-visible",
                    "guest"
                ],
                [
                    "checkout.readiness.optimization_decision",
                    "optimization-declined",
                    "cart-readiness-optimization-visible",
                    "guest"
                ],
            ]
        );
        let ready = Snapshot {
            status: "needs-resolution",
            ..odd
        };
        let told = events(&ready, Actor::SignedIn);
        assert_eq!(of(&told[0], "scenario_state"), "unassigned-fulfillment");
        assert_eq!(of(&told[0], "actor_mode"), "signed-in");
    }
}
