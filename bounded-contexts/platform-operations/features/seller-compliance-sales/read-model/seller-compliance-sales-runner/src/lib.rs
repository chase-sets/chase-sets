//! The leased seller compliance sales projection: Ordering's created and
//! cancelled orders and Payments' captures and refunds build one fact row per
//! order and one sale row per payment and order, whichever side arrives
//! first. Its two subscriptions run under the group's one lease, with the
//! group's replay-only reset-and-replay recovery and the operator's
//! blocked-stream retry of either member. No bootstrap, wake or readiness.
//! See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod facts;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod sql;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "platform-operations.seller-compliance-sales-projection";
pub const PROJECTION: &str = "seller-compliance-sales-projection";
pub const LEASE: &str = "projection-group:platform-operations.seller-compliance-sales-projection";
pub const ORDERS_KEY: &str = "seller-compliance-sales-projection:ordering:v1";
pub const PAYMENTS_KEY: &str = "seller-compliance-sales-projection:payments:v1";
pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const PAYMENT_CAPTURED: &str = "payments.payment-captured";
pub const PAYMENT_REFUNDED: &str = "payments.payment-refunded";
/// The worker graph's order, which each member's event page binds.
pub const ORDERS_EVENT_TYPES: [&str; 2] = [ORDER_CREATED, ORDER_CANCELLED];
pub const PAYMENTS_EVENT_TYPES: [&str; 2] = [PAYMENT_CAPTURED, PAYMENT_REFUNDED];
/// The subscriptions' manifest orders.
pub const ORDERS_ORDER: u32 = 82;
pub const PAYMENTS_ORDER: u32 = 83;
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: [&str; 2] = [
    "platform_operations_seller_compliance_order_facts",
    "platform_operations_seller_compliance_sales",
];

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "platform-operations",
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
        rejected: "seller compliance sale mutation rejected",
        interrupted: "seller compliance sale transaction interrupted",
    }
}

pub const ORDERS: Replay = replay("ordering", ORDERS_KEY, &ORDERS_EVENT_TYPES);
pub const PAYMENTS: Replay = replay("payments", PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its member stalls on it.
    Data,
    /// The incumbent handler throws (no order or payment id), so the stream
    /// is quarantined on both sides.
    Poison,
    /// An array or object the incumbent turns into text. The member stalls.
    Coercion(&'static str),
}
