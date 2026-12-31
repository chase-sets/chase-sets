//! What is counted of a cart that was asked whether it can be checked out: that it had lines nobody can
//! send yet, and what its buyer decided about a cheaper Listing. `cart-readiness-observability.ts`.
//! And that a guest's cart could not be taken into an account's, that a buyer was shown a checkout, and
//! that one could not go on because its cart had changed.
//! No label says whose cart it was or what is in it.

use crate::{
    Row,
    readiness::{CONTRACT, Snapshot},
    session_state::says,
    sessions::{CART, REGROUPED, STALE, UNRESOLVED},
};
use chase_sets_projection_runner::js;
use opentelemetry::{KeyValue, global, metrics::Counter};
use serde_json::Value;

/// The code of a discount nobody can use yet, and of a saved way to pay that a guest names.
pub const UNSUPPORTED: &str = "checkout_economics_unsupported";
pub const NOT_SAVED: &str = "saved_checkout_instrument_unavailable";
/// What a checkout that was not begun from a cart is judged by.
const READ: &str = "checkout.session-read-model";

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

    /// `recordBuyCheckoutReviewRendered` and `recordSplitGroupSummaryRendered`
    pub fn reviewed(&self, session: &Row, actor: Actor) {
        for labels in reviewed(session, actor) {
            self.count(labels);
        }
    }

    /// `recordSellListConfirmationActivity`
    pub fn sold(&self, confirmation: &Row, actor: Actor) {
        self.count(sold(confirmation, actor));
    }

    /// `recordActiveSessionStaleRecovery`
    pub fn stale(&self, actor: Actor) {
        self.count(stale(actor));
    }

    /// `recordUnassignedFulfillmentFailure`
    pub fn unassigned(&self, actor: Actor) {
        self.count(unassigned(actor));
    }

    /// What a buyer is told cannot be done, under its code: `recordAddressServiceabilityFailure`,
    /// `recordUnsupportedCustomerEconomicsInput` and `recordDisabledSavedInstrumentFailure`, with the two above.
    pub fn refused(&self, code: &str, actor: Actor) {
        if let Some(labels) = refused(code, actor) {
            self.count(labels);
        }
    }

    /// `recordChangedEconomicsReview`: what it comes to has changed since the buyer saw it.
    pub fn changed(&self, session: &Row, actor: Actor) {
        if let Some(labels) = went_on(session, actor, Step::Changed) {
            self.count(labels);
        }
    }

    /// `recordConfirmationPendingHandoff`: a payment has begun, now or when this was asked before.
    pub fn paying(&self, session: &Row, actor: Actor, is_new: bool) {
        if let Some(labels) = went_on(session, actor, Step::Paying { is_new }) {
            self.count(labels);
        }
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

/// Where a checkout began, by what it is judged and how that stands. None for one that began from an Offer,
/// which is not counted.
fn began(session: &Row) -> Option<[&'static str; 3]> {
    let is_from = |from: &str| session.get("source_type").is_some_and(|said| said == from);
    if is_from("offer-intent") {
        return None;
    }
    let is_judged = says(session.get("cart_readiness_snapshot"));
    Some(match is_from(CART) {
        true if is_judged => ["buy-cart-readiness", CONTRACT, "fresh"],
        true => ["buy-cart-readiness", CONTRACT, "missing"],
        false if is_from("buy-now") => ["buy-now", READ, "not-applicable"],
        false => ["offer-intent", READ, "not-applicable"],
    })
}

/// How a buyer went on with a checkout.
#[derive(Clone, Copy)]
enum Step {
    Changed,
    Paying { is_new: bool },
}

fn went_on(session: &Row, actor: Actor, step: Step) -> Option<Labels> {
    let [entry, contract, snapshot] = began(session)?;
    let shown = Shown {
        name: "checkout.economics.changed_review_required",
        class: "recovery",
        alert: "support-alert",
        needs_operator: "true",
        entry,
        scenario: "blocked",
        visible: "checkout-review-visible",
        effects: "not-attempted",
        contract,
        snapshot,
        revision: "fulfillment-preview-stale",
        has_reference: "false",
        budget: "totals-refresh",
        capability: "blocked",
    };
    let Step::Paying { is_new } = step else {
        return Some(shown.labels(actor));
    };
    let shown = Shown {
        name: "checkout.reconciliation.pending_visible",
        class: "handoff",
        scenario: "pending-downstream",
        visible: "support-safe-status-visible",
        effects: "pending-downstream",
        contract: "downstream-owned-fact",
        revision: "current",
        has_reference: "true",
        budget: "support-lookup",
        capability: "enabled",
        ..shown
    };
    Some(shown.labels(actor).map(|(name, word)| match name {
        "provider_category" => (name, "payments"),
        "downstream_status" if is_new => (name, "payment-started"),
        "downstream_status" => (name, "payment-already-started"),
        _ => (name, word),
    }))
}

/// What is counted of a refusal while a buyer checks out, if anything is of its code.
fn refused(code: &str, actor: Actor) -> Option<Labels> {
    let shown = Shown {
        name: "checkout.address.serviceability_failed",
        class: "recovery",
        alert: "support-alert",
        needs_operator: "true",
        entry: "active-session",
        scenario: "blocked",
        visible: "checkout-permanent-recovery-visible",
        effects: "not-attempted",
        contract: READ,
        snapshot: "fresh",
        revision: "current",
        has_reference: "false",
        budget: "totals-refresh",
        capability: "blocked",
    };
    let unable = Shown {
        name: "checkout.capability.promo_credit_gift_card_state",
        class: "capability-state",
        alert: "operator-alert",
        scenario: "unsupported-capability",
        visible: "checkout-review-visible",
        snapshot: "not-applicable",
        ..shown
    };
    let (shown, provider, scan) = match code {
        STALE | REGROUPED => return Some(stale(actor)),
        UNRESOLVED => return Some(unassigned(actor)),
        "shipping_address_required"
        | "shipping_address_unsupported"
        | "shipping_address_restricted" => (shown, "fulfillment", "not-applicable"),
        UNSUPPORTED => (unable, "payments", "not-applicable"),
        NOT_SAVED => {
            let shown = Shown {
                name: "checkout.capability.accelerated_or_saved_disabled",
                scenario: "disabled-capability",
                ..unable
            };
            (shown, "payments", "blocked-before-checkout")
        }
        _ => return None,
    };
    Some(shown.labels(actor).map(|(name, word)| match name {
        "provider_category" => (name, provider),
        "fresh_state_scan_result" => (name, scan),
        _ => (name, word),
    }))
}

/// What is counted of a checkout a buyer is shown. One that began from an Offer is not.
fn reviewed(session: &Row, actor: Actor) -> Vec<Labels> {
    let is_cart = session.get("source_type").is_some_and(|from| from == CART);
    let Some([entry, contract, snapshot]) = began(session) else {
        return Vec::new();
    };
    let shown = Shown {
        name: match actor {
            Actor::Guest => "checkout.buy.guest_review_rendered",
            Actor::SignedIn => "checkout.buy.signed_in_review_rendered",
        },
        class: "checkout-entry",
        alert: "event-only",
        needs_operator: "false",
        entry,
        scenario: "normal",
        visible: "checkout-review-visible",
        effects: "forbidden-before-confirm",
        contract,
        snapshot,
        revision: "current",
        has_reference: "false",
        budget: "checkout-entry-review-render",
        capability: "not-required",
    };
    let handoff = session.get("split_group_handoff");
    let of = |name: &str| handoff.and_then(|handoff| handoff.get(name));
    let is_named = |reference: Option<&Value>| {
        let reference = reference.and_then(Value::as_str);
        reference.is_some_and(|reference| !js::trim(reference).is_empty())
    };
    let groups = of("groups").and_then(Value::as_array);
    let groups = groups.filter(|groups| is_cart && groups.len() > 1);
    let split = groups.map(|groups| {
        let mut references = groups.iter().map(|group| group.get("supportReference"));
        let is_named = is_named(of("supportReference")) || references.any(is_named);
        Shown {
            name: "checkout.buy.split_group_summary_rendered",
            alert: "operator-alert",
            needs_operator: "true",
            scenario: "split-group",
            has_reference: if is_named { "true" } else { "false" },
            capability: "enabled",
            ..shown
        }
    });
    let shown = [Some(shown), split].into_iter().flatten();
    shown.map(|shown| shown.labels(actor)).collect()
}

fn stale(actor: Actor) -> Labels {
    let shown = Shown {
        name: "checkout.session.active_stale_recovery",
        class: "recovery",
        alert: "fresh-state-alert",
        needs_operator: "true",
        entry: "active-session",
        scenario: "active-session-stale",
        visible: "checkout-permanent-recovery-visible",
        effects: "not-attempted",
        contract: READ,
        snapshot: "stale",
        revision: "stale",
        has_reference: "false",
        budget: "active-session-reload",
        capability: "blocked",
    };
    shown.labels(actor)
}

/// What a buyer sees of a checkout session, in the words of its event's profile.
#[derive(Clone, Copy)]
struct Shown {
    name: &'static str,
    class: &'static str,
    alert: &'static str,
    needs_operator: &'static str,
    entry: &'static str,
    scenario: &'static str,
    visible: &'static str,
    effects: &'static str,
    contract: &'static str,
    snapshot: &'static str,
    revision: &'static str,
    has_reference: &'static str,
    budget: &'static str,
    capability: &'static str,
}

impl Shown {
    fn labels(self, actor: Actor) -> Labels {
        [
            ("context", "checkout"),
            ("event_name", self.name),
            ("telemetry_class", self.class),
            ("alert_class", self.alert),
            ("entry_source", self.entry),
            ("actor_mode", actor.mode()),
            ("scenario_state", self.scenario),
            ("visible_state", self.visible),
            ("side_effect_status", self.effects),
            ("operator_signal_required", self.needs_operator),
            ("readiness_contract", self.contract),
            ("readiness_snapshot_state", self.snapshot),
            ("source_revision_state", self.revision),
            ("fresh_write_receipt_presence", "not-provided"),
            ("support_reference_present", self.has_reference),
            ("performance_budget_id", self.budget),
            ("provider_category", "none"),
            ("risk_category", "none"),
            ("downstream_status", "not-started"),
            ("capability_decision", self.capability),
            ("fresh_state_scan_result", "not-applicable"),
        ]
    }
}

/// What is counted of a confirmation a seller is shown, and how far its sale has come.
fn sold(confirmation: &Row, actor: Actor) -> Labels {
    let summary = confirmation.get("handoff_summary");
    let effects = summary.and_then(|summary| summary.get("sideEffects"));
    let effects = effects.and_then(Value::as_object);
    let is = |status: &str| effects.is_some_and(|all| all.values().any(|effect| effect == status));
    let come = match (is("handoff-recorded"), is("pending-downstream")) {
        _ if is("failed") => "failed",
        (true, true) => "handoff-recorded-pending-downstream",
        (true, false) => "handoff-recorded",
        (false, true) => "pending-downstream",
        (false, false) => "recorded",
    };
    let shown = Shown {
        name: "checkout.sell.confirmation_activity_recorded",
        class: "confirmation",
        alert: "support-alert",
        needs_operator: "true",
        entry: "sell-list-readiness",
        scenario: "pending-downstream",
        visible: "seller-confirmation-visible",
        effects: "pending-downstream",
        contract: "checkout.sell-list-readiness.v1",
        snapshot: "recorded",
        revision: "recorded",
        has_reference: "true",
        budget: "seller-confirmation-load",
        capability: "enabled",
    };
    shown.labels(actor).map(|(name, word)| match name {
        "provider_category" => (name, "marketplace"),
        "downstream_status" => (name, come),
        _ => (name, word),
    })
}

/// What is counted of a checkout that did not begin because nobody could send what was in it.
fn unassigned(actor: Actor) -> Labels {
    let shown = Shown {
        name: "checkout.readiness.unassigned_fulfillment",
        class: "readiness",
        alert: "support-alert",
        needs_operator: "true",
        entry: "buy-now",
        scenario: "unassigned-fulfillment",
        visible: "readiness-decision-visible",
        effects: "not-attempted",
        contract: "checkout.buy-readiness.v1",
        snapshot: "not-applicable",
        revision: "missing-assigned-fulfillment",
        has_reference: "false",
        budget: "buy-cart-readiness-evaluation",
        capability: "blocked",
    };
    shown.labels(actor).map(|(name, word)| match name {
        "provider_category" => (name, "fulfillment"),
        "fresh_state_scan_result" => (name, "blocked-before-checkout"),
        _ => (name, word),
    })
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
    use serde_json::json;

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
    fn a_sale_is_counted_by_how_far_it_has_come() {
        for (effects, come) in [
            (
                json!({ "sale": "handoff-recorded", "label": "failed" }),
                "failed",
            ),
            (
                json!({ "sale": "handoff-recorded", "label": "pending-downstream" }),
                "handoff-recorded-pending-downstream",
            ),
            (json!({ "sale": "handoff-recorded" }), "handoff-recorded"),
            (
                json!({ "label": "pending-downstream" }),
                "pending-downstream",
            ),
            (json!({ "label": "not-applicable" }), "recorded"),
            (Value::Null, "recorded"),
        ] {
            let row = json!({ "handoff_summary": { "sideEffects": effects } });
            let told = sold(row.as_object().unwrap(), Actor::SignedIn);
            assert_eq!(of(&told, "downstream_status"), come);
            assert_eq!(of(&told, "provider_category"), "marketplace");
        }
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

    #[test]
    fn a_refusal_is_counted_by_its_code() {
        for (code, state) in [
            (
                "shipping_address_unsupported",
                [
                    "checkout.address.serviceability_failed",
                    "blocked",
                    "fulfillment",
                    "not-applicable",
                ],
            ),
            (
                UNSUPPORTED,
                [
                    "checkout.capability.promo_credit_gift_card_state",
                    "unsupported-capability",
                    "payments",
                    "not-applicable",
                ],
            ),
            (
                NOT_SAVED,
                [
                    "checkout.capability.accelerated_or_saved_disabled",
                    "disabled-capability",
                    "payments",
                    "blocked-before-checkout",
                ],
            ),
        ] {
            let told = refused(code, Actor::Guest).unwrap();
            let names = [
                "event_name",
                "scenario_state",
                "provider_category",
                "fresh_state_scan_result",
            ];
            assert_eq!(names.map(|name| of(&told, name)), state, "{code}");
            assert_eq!(of(&told, "downstream_status"), "not-started");
        }
        assert!(refused("payment_quote_required", Actor::Guest).is_none());
    }

    #[test]
    fn a_checkout_that_goes_on_is_counted_unless_it_began_from_an_offer() {
        let session = |from: &str| {
            let row = json!({ "source_type": from, "cart_readiness_snapshot": null });
            row.as_object().unwrap().clone()
        };
        let cart = session(CART);
        let told = went_on(&cart, Actor::SignedIn, Step::Changed).unwrap();
        assert_eq!(
            of(&told, "source_revision_state"),
            "fulfillment-preview-stale"
        );
        assert_eq!(of(&told, "readiness_snapshot_state"), "missing");
        assert_eq!(of(&told, "provider_category"), "none");
        for (is_new, status) in [
            (true, "payment-started"),
            (false, "payment-already-started"),
        ] {
            let told = went_on(&cart, Actor::SignedIn, Step::Paying { is_new }).unwrap();
            assert_eq!(of(&told, "downstream_status"), status);
            assert_eq!(of(&told, "provider_category"), "payments");
            assert_eq!(of(&told, "capability_decision"), "enabled");
            let offer = session("offer-intent");
            assert!(went_on(&offer, Actor::SignedIn, Step::Paying { is_new }).is_none());
        }
    }
}
