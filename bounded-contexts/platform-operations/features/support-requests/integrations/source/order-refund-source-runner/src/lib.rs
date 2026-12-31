//! The leased support order-refund-source group: what the buyer paid for an
//! order, from Ordering and Payments, and what of it was refunded, for the
//! refund Support states. Both subscriptions run under the group's one lease,
//! with the group's replay-only recovery and the operator's blocked-stream
//! retry of either member. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "support.order-refund-source-projection";
pub const PROJECTION: &str = "support-order-refund-source-projection";
pub const LEASE: &str =
    "projection-group:platform-operations.support-order-refund-source-projection";
pub const ORDERING_KEY: &str = "support-order-refund-source-projection:ordering:v1";
pub const PAYMENTS_KEY: &str = "support-order-refund-source-projection:payments:v1";
pub const CREATED: &str = "payments.payment-created";
pub const CAPTURED: &str = "payments.payment-captured";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const ORDERING_EVENT_TYPES: [&str; 1] = ["ordering.order.created"];
pub const PAYMENTS_EVENT_TYPES: [&str; 3] = [CREATED, CAPTURED, REFUNDED];
/// The subscriptions' manifest orders.
pub const ORDERING_ORDER: u32 = 73;
pub const PAYMENTS_ORDER: u32 = 74;

pub mod plan;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Replay};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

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
        rejected: "order refund source mutation rejected",
        interrupted: "order refund source transaction interrupted",
    }
}

pub const ORDERING: Replay = replay("ordering", ORDERING_KEY, &ORDERING_EVENT_TYPES);
pub const PAYMENTS: Replay = replay("payments", PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
