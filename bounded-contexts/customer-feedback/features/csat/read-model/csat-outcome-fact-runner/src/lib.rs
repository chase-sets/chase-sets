//! The leased Customer Feedback CSAT outcome fact projection: nine source
//! contexts' completed outcomes, one immutable row per idempotency key. Its
//! nine subscriptions run under the group's one lease, with the group's
//! truncating reset-and-replay recovery and the operator's blocked-stream
//! retry of any member. No bootstrap, wake, readiness or serving change. See
//! the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod outcomes;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "customer-feedback.csat-outcome-fact-projection";
pub const PROJECTION: &str = "customer-feedback-csat-outcome-fact-projection";
pub const LEASE: &str =
    "projection-group:customer-feedback.customer-feedback-csat-outcome-fact-projection";
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["customer_feedback_csat_outcome_facts"];
pub const TRUNCATE: &str = "TRUNCATE TABLE customer_feedback_csat_outcome_facts";

pub const SESSION_STARTED: &str = "auth.session.started";
pub const REGISTRATION_COMPLETED: &str = "identity.registration.completed";
pub const ONBOARDING_COMPLETED: &str = "identity.onboarding.completed";
pub const SEARCH_STARTED: &str = "discovery.search-session.started";
pub const SHIPMENT_DELIVERED: &str = "fulfillment.shipment.delivered";
pub const PAYMENT_CAPTURED: &str = "payments.payment-captured";
pub const PAYOUT_COMPLETED: &str = "settlement.payout.completed";
pub const SUPPORT_RESOLVED: &str = "support.support-request.resolved";
pub const LISTING_PUBLISHED: &str = "marketplace.listing.published";
pub const OFFER_ACCEPTED: &str = "marketplace.offer.accepted";
pub const REVIEW_SUBMITTED: &str = "marketplace.review.submitted";
pub const ITEM_CREATED: &str = "inventory.item.created";
pub const ITEM_ADJUSTED: &str = "inventory.item.adjusted";

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "customer-feedback",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "customer feedback csat outcome mutation rejected",
        interrupted: "customer feedback csat outcome transaction interrupted",
    }
}

/// A member's replay (its source, its checkpoint and the event types its page
/// binds) and its order in the worker graph.
macro_rules! members {
    ($($name:ident $order:ident $at:literal $source:literal $types:expr;)+) => {
        $(pub const $order: u32 = $at;
        pub const $name: Replay = replay(
            $source,
            concat!("customer-feedback-csat-outcome-fact-projection:", $source, ":v1"),
            &$types,
        );)+
        /// The nine subscriptions in manifest order, which is `1` to `9`.
        pub const REPLAYS: [Replay; 9] = [$($name),+];
    };
}
members! {
    AUTH AUTH_ORDER 1 "auth" [SESSION_STARTED];
    IDENTITY IDENTITY_ORDER 2 "identity" [REGISTRATION_COMPLETED, ONBOARDING_COMPLETED];
    DISCOVERY DISCOVERY_ORDER 3 "discovery" [SEARCH_STARTED];
    FULFILLMENT FULFILLMENT_ORDER 4 "fulfillment" [SHIPMENT_DELIVERED];
    PAYMENTS PAYMENTS_ORDER 5 "payments" [PAYMENT_CAPTURED];
    SETTLEMENT SETTLEMENT_ORDER 6 "settlement" [PAYOUT_COMPLETED];
    PLATFORM_OPERATIONS PLATFORM_OPERATIONS_ORDER 7 "platform-operations" [SUPPORT_RESOLVED];
    MARKETPLACE MARKETPLACE_ORDER 8 "marketplace" [LISTING_PUBLISHED, OFFER_ACCEPTED, REVIEW_SUBMITTED];
    INVENTORY INVENTORY_ORDER 9 "inventory" [ITEM_CREATED, ITEM_ADJUSTED];
}
