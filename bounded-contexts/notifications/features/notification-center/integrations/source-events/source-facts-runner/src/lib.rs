//! The leased Notifications source-facts group: the commerce, support,
//! customer-feedback and repricing facts of eight other contexts into
//! Notifications' outbox, each subscription under the group's one lease, with
//! the group's recovery, which keeps every row, and the operator's
//! blocked-stream retry of any member. No bootstrap, wake, readiness or serving
//! change. Each fact
//! becomes the outbox rows of the incumbent `buildNotifications*ProjectionHandlers`;
//! an opened support case is also stored for its later facts to route by.
//!
//! `disputes` is a second group under its own lease: what Payments reports of a
//! dispute, into the same outbox. See the README for what neither covers.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod commerce;
pub mod copy;
pub mod disputes;
pub mod message;
pub mod operations;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod support;
#[cfg(test)]
mod tests;
pub mod value;

/// The contract of the group that tells of payment disputes.
pub use disputes::REPLAY;
pub use message::{ENQUEUE_SQL, Enqueue, Message};
pub use value::Stop;

pub const PROJECTION: &str = "notifications-source-facts-outbox-projection";
pub const LEASE: &str =
    "projection-group:notifications.notifications-source-facts-outbox-projection";

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const HOLD_CONSUMED: &str = "inventory.hold.consumed";
pub const RESTOCK_PENDING: &str = "inventory.restock-decision.pending";
pub const PAYOUT_READINESS: &str = "settlement.payout-readiness.recorded";
pub const AVAILABILITY_ENABLED: &str = "marketplace.seller-listing-availability.enabled";
pub const ATTENTION_REQUESTED: &str = "customer-feedback.case.attention-requested";
pub const FOLLOW_UP_REQUESTED: &str = "customer-feedback.case.follow-up-requested";
pub const ATTENTION_DIGEST: &str = "customer-feedback.attention.digest-requested";
pub const REPRICING_DIGEST: &str = "pricing.repricing-activity.digest-requested";
pub const CASE_OPENED: &str = "support.support-request.opened";
pub const CASE_RESPONSE: &str = "support.support-request.response-recorded";
pub const CASE_OFFER_DECLINED: &str = "support.support-request.offer-declined";
pub const CASE_ESCALATED: &str = "support.support-request.escalated";
pub const CASE_RESOLVED: &str = "support.support-request.resolved";
pub const CASE_CANCELLED: &str = "support.support-request.cancelled";
pub const CASE_REMINDER: &str = "support.support-request.response-reminder-emitted";
pub const CASE_RETURN_DELIVERED: &str = "support.support-request.return-delivered";
pub const CASE_RETURN_DISPUTED: &str = "support.support-request.return-condition-disputed";
pub const CASE_RETURN_DECIDED: &str = "support.support-request.return-decided";
pub const CASE_RETURN_REFUNDED: &str = "support.support-request.return-refund-released";

const fn replay(
    subscription: &'static str,
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection: PROJECTION,
        source,
        target: "notifications",
        version,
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
        rejected: "notification source fact mutation rejected",
        interrupted: "notification source fact transaction interrupted",
    }
}

// The eight subscriptions, with the manifest's versions, event types and
// orders. None declares a stream prefix.
pub const ORDERING: Replay = replay(
    "notifications.ordering-facts-projection",
    "ordering",
    1,
    "notifications-source-facts-outbox-projection:ordering:v1",
    &[ORDER_CREATED, ORDER_CANCELLED],
);
pub const ORDERING_ORDER: u32 = 20;
pub const FULFILLMENT: Replay = replay(
    "notifications.fulfillment-facts-projection",
    "fulfillment",
    2,
    "notifications-source-facts-outbox-projection:fulfillment:v2",
    &[DISPATCHED, DELIVERED],
);
pub const FULFILLMENT_ORDER: u32 = 30;
pub const INVENTORY: Replay = replay(
    "notifications.inventory-facts-projection",
    "inventory",
    1,
    "notifications-source-facts-outbox-projection:inventory:v1",
    &[HOLD_CONSUMED, RESTOCK_PENDING],
);
pub const INVENTORY_ORDER: u32 = 40;
pub const SETTLEMENT: Replay = replay(
    "notifications.settlement-facts-projection",
    "settlement",
    1,
    "notifications-source-facts-outbox-projection:settlement:v1",
    &[PAYOUT_READINESS],
);
pub const SETTLEMENT_ORDER: u32 = 50;
pub const MARKETPLACE: Replay = replay(
    "notifications.marketplace-facts-projection",
    "marketplace",
    1,
    "notifications-source-facts-outbox-projection:marketplace:v1",
    &[AVAILABILITY_ENABLED],
);
pub const MARKETPLACE_ORDER: u32 = 60;
pub const CUSTOMER_FEEDBACK: Replay = replay(
    "notifications.customer-feedback-facts-projection",
    "customer-feedback",
    1,
    "notifications-source-facts-outbox-projection:customer-feedback:v1",
    &[ATTENTION_REQUESTED, FOLLOW_UP_REQUESTED, ATTENTION_DIGEST],
);
pub const CUSTOMER_FEEDBACK_ORDER: u32 = 70;
pub const PLATFORM_OPERATIONS: Replay = replay(
    "notifications.support-dispute-facts-projection",
    "platform-operations",
    1,
    "notifications-source-facts-outbox-projection:platform-operations:v1",
    &[
        CASE_OPENED,
        CASE_RESPONSE,
        CASE_OFFER_DECLINED,
        CASE_ESCALATED,
        CASE_RESOLVED,
        CASE_CANCELLED,
        CASE_REMINDER,
        CASE_RETURN_DELIVERED,
        CASE_RETURN_DISPUTED,
        CASE_RETURN_DECIDED,
        CASE_RETURN_REFUNDED,
    ],
);
pub const PLATFORM_OPERATIONS_ORDER: u32 = 80;
pub const PRICING: Replay = replay(
    "notifications.pricing-repricing-facts-projection",
    "pricing",
    1,
    "notifications-source-facts-outbox-projection:pricing:v1",
    &[REPRICING_DIGEST],
);
pub const PRICING_ORDER: u32 = 90;

/// The group's subscriptions in the order it runs them.
pub const REPLAYS: [(Replay, u32); 8] = [
    (ORDERING, ORDERING_ORDER),
    (FULFILLMENT, FULFILLMENT_ORDER),
    (INVENTORY, INVENTORY_ORDER),
    (SETTLEMENT, SETTLEMENT_ORDER),
    (MARKETPLACE, MARKETPLACE_ORDER),
    (CUSTOMER_FEEDBACK, CUSTOMER_FEEDBACK_ORDER),
    (PLATFORM_OPERATIONS, PLATFORM_OPERATIONS_ORDER),
    (PRICING, PRICING_ORDER),
];

/// The messages of a fact that needs nothing but itself, in the incumbent's
/// order; none for a type the group does not notify about.
pub fn messages(row: &Fact) -> Result<Vec<Message>, Stop> {
    match row.kind.as_str() {
        ORDER_CREATED => commerce::order_created(row),
        ORDER_CANCELLED => commerce::order_cancelled(row),
        DISPATCHED => commerce::dispatched(row),
        DELIVERED => commerce::delivered(row),
        HOLD_CONSUMED => commerce::hold_consumed(row),
        RESTOCK_PENDING => commerce::restock_pending(row),
        PAYOUT_READINESS => commerce::payout_readiness(row),
        AVAILABILITY_ENABLED => commerce::availability_enabled(row),
        REPRICING_DIGEST => operations::repricing_digest(row),
        _ => Ok(Vec::new()),
    }
}
