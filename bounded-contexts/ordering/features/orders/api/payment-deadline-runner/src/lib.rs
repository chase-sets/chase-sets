//! Ordering's `ordering.payment-deadline-sweep`: what becomes of an order that nobody paid
//! in time. Whether somebody did after all is Payments' to find out. See the README.
pub use chase_sets_ordering_support_cancellation_runner::CANCELLED;
use chase_sets_ordering_support_cancellation_runner::order::Order;
use chase_sets_projection_runner::Fact;
use serde_json::Value;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// Why the job cancels an order.
pub const REASON: &str = "payment-deadline";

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
