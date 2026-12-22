//! The leased Ordering support cancellation reaction pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A support resolution that cancels an order becomes the
//! incumbent's `CancelOrder` command: the order's stream is read, folded and
//! decided as `evolveOrderingOrder` and `decideOrderingOrder` do, and the
//! event it decides is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use order::Order;
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod order;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "ordering.support-cancellation";
pub const PROJECTION: &str = "ordering-support-cancellation";
pub const CHECKPOINT: &str = "ordering-support-cancellation:platform-operations:v1";
pub const LEASE: &str = "projection-group:ordering.ordering-support-cancellation";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const EVENT_TYPES: [&str; 1] = [RESOLVED];
/// The reaction writes no table. Its events are its whole output.
pub const OWNED_TABLES: &[&str] = &[];
/// The event the command appends.
pub const CANCELLED: &str = "ordering.order.cancelled";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "ordering",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "ordering support cancellation rejected",
    interrupted: "ordering support cancellation transaction interrupted",
};

/// The `CancelOrder` command a resolution dispatches.
#[derive(Clone, Debug, PartialEq)]
pub struct Cancel {
    /// The order's stream.
    pub stream: String,
    /// `resolution.resolvedAt` as stored. The decider checks it last.
    pub at: Option<Value>,
    pub reason: &'static str,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// An order id JavaScript would render from an array or object. The group
    /// stalls rather than name a stream the incumbent might not.
    OrderId,
}

/// The incumbent handler's command for a stored fact, `None` for another type
/// or a resolution that cancels nothing.
pub fn command(row: &Fact) -> Result<Option<Cancel>, Stop> {
    if row.kind != RESOLVED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // Reading a member of null or undefined throws. Of another value without
    // the member it is undefined, which is no cancellation.
    let resolution = match data.get("resolution") {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(resolution) => resolution,
    };
    if resolution.get("resolutionType").and_then(Value::as_str) != Some("cancel-order") {
        return Ok(None);
    }
    let stream = order::stream(data).ok_or(Stop::OrderId)?;
    let seller = data.get("flowType").and_then(Value::as_str) == Some("seller-cannot-fulfill");
    Ok(Some(Cancel {
        stream,
        at: resolution.get("resolvedAt").cloned(),
        reason: if seller {
            "seller-cannot-fulfill"
        } else {
            "support-cancel-order"
        },
    }))
}

/// The payload of the `ordering.order.cancelled` event `CancelOrder` decides
/// for an order's complete history, or `None` for an order already cancelled.
pub fn decide(history: &[Fact], cancel: &Cancel) -> Result<Option<Value>, Stop> {
    let order = Order::fold(history).ok_or(Stop::Poison)?;
    if !order.known {
        return Err(Stop::Poison);
    }
    if order.status == Some("cancelled") {
        return Ok(None);
    }
    // Every other status an order has once created can be cancelled.
    let at = cancel.at.as_ref().and_then(Value::as_str).map(js::trim);
    let at = at.filter(|at| !at.is_empty()).ok_or(Stop::Poison)?;
    let payload = order.cancelled(at, cancel.reason, &order.requests);
    payload.map(Some).ok_or(Stop::Poison)
}
