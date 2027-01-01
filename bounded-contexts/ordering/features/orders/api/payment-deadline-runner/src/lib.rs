//! Three of Ordering's jobs that end an order over its payment. `ordering.payment-deadline-sweep`
//! ends one that nobody paid in time, `ordering.payment-dispute-lost` one whose whole payment
//! the bank gave back before it shipped, and `ordering.refunded-order-cancellation` one that
//! was refunded in full before anybody packed it. What became of the payment is Payments' to
//! find out. See the README.
pub use chase_sets_ordering_support_cancellation_runner::CANCELLED;
use chase_sets_ordering_support_cancellation_runner::order::Order;
use chase_sets_projection_runner::Fact;
use serde_json::Value;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// Why each job cancels an order.
pub const REASON: &str = "payment-deadline";
pub const DISPUTE_LOST: &str = "payment-dispute-lost";
/// As a support case that ends with the cancellation of its order does.
pub const REFUNDED: &str = "support-cancel-order";

/// The facts of an order make none.
#[derive(Debug, PartialEq, Eq)]
pub struct Refused;

/// What `CancelOrder` decides at `at` about an order after its complete `history`: the
/// payload of its `CANCELLED`, or `None` when it no longer waits to be paid.
pub fn cancel(history: &[Fact], at: &str) -> Result<Option<Value>, Refused> {
    let order = Order::fold(history).filter(|order| order.known);
    let order = order.ok_or(Refused)?;
    if order.status != Some("pending-payment") {
        return Ok(None);
    }
    let payload = order.cancelled(at, REASON, &order.requests);
    payload.map(Some).ok_or(Refused)
}

/// What `CancelOrder` decides at `at` about an order whose payment was lost in a dispute,
/// after its complete `history`. `packing` is since when its seller packs it, if anybody
/// does. `None` for one that is cancelled already; one that is not paid is refused.
pub fn cancel_lost(
    history: &[Fact],
    at: &str,
    packing: Option<&str>,
) -> Result<Option<Value>, Refused> {
    let order = Order::fold(history).filter(|order| order.known);
    let order = order.ok_or(Refused)?;
    match order.status {
        Some("cancelled") => return Ok(None),
        Some("ready-for-fulfillment") => {}
        _ => return Err(Refused),
    }
    let payload = order.cancelled(at, DISPUTE_LOST, &order.requests);
    let mut payload = payload.ok_or(Refused)?;
    if let Some(packing) = packing {
        payload["packingStartedAt"] = packing.into();
    }
    Ok(Some(payload))
}

/// What `CancelOrder` decides at `at` about an order that was refunded in full, after its
/// complete `history`. `None` for one that is cancelled already.
pub fn cancel_refunded(history: &[Fact], at: &str) -> Result<Option<Value>, Refused> {
    let order = Order::fold(history).filter(|order| order.known);
    let order = order.ok_or(Refused)?;
    if order.status == Some("cancelled") {
        return Ok(None);
    }
    let payload = order.cancelled(at, REFUNDED, &order.requests);
    payload.map(Some).ok_or(Refused)
}
