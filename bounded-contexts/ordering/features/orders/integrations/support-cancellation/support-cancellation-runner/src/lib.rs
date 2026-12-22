//! The leased Ordering support cancellation reaction pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A support resolution that cancels an order becomes the
//! incumbent's `CancelOrder` command: the order's stream is read, folded and
//! decided as `evolveOrderingOrder` and `decideOrderingOrder` do, and the
//! event it decides is appended. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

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
    let order = match data.get("orderId") {
        None => "undefined".to_owned(),
        Some(Value::String(id)) => id.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::OrderId),
        Some(scalar) => js::stringify(scalar),
    };
    let seller = data.get("flowType").and_then(Value::as_str) == Some("seller-cannot-fulfill");
    Ok(Some(Cancel {
        stream: format!("ordering.order-{order}"),
        at: resolution.get("resolvedAt").cloned(),
        reason: if seller {
            "seller-cannot-fulfill"
        } else {
            "support-cancel-order"
        },
    }))
}

/// The members of `OrderingOrderState` the command reads. An absent member is
/// JavaScript's undefined, which `JSON.stringify` leaves out.
#[derive(Default)]
struct Order {
    /// Whether `orderId` is anything but null.
    known: bool,
    id: Option<Value>,
    buyer: Option<Value>,
    destination: Option<Value>,
    requests: Vec<Map<String, Value>>,
    status: Option<&'static str>,
}

/// `===` between two stored values: an array or object equals only itself.
fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Sets a member, or removes it for undefined.
fn put(fields: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    match value {
        Some(value) => fields.insert(key.to_owned(), value.clone()),
        None => fields.remove(key),
    };
}

impl Order {
    /// `evolveOrderingOrder`. `None` is a throw, including for a type the
    /// aggregate does not know.
    fn evolve(&mut self, event: &Fact) -> Option<()> {
        // The incumbent's stream read throws on a payload that is not an object,
        // whatever its type, before it folds anything.
        let data = event.payload.as_object()?;
        match event.kind.as_str() {
            "ordering.order.created" => {
                let id = data.get("orderId");
                *self = Self {
                    known: !id.is_some_and(Value::is_null),
                    id: id.cloned(),
                    buyer: data.get("buyerAccountId").cloned(),
                    destination: data.get("shippingDestinationSnapshot").cloned(),
                    requests: data
                        .get("reservationRequests")?
                        .as_array()?
                        .iter()
                        .map(requested)
                        .collect::<Option<_>>()?,
                    status: Some("pending-reservation"),
                };
            }
            "ordering.order.line-item-amounts-published" => {}
            "ordering.order.reservation-confirmed" => {
                self.settle(data, "confirmed", "holdId", data.get("holdId"));
            }
            "ordering.order.reservation-rejected" => {
                self.settle(data, "rejected", "rejectionReason", data.get("reason"));
            }
            "ordering.order.reservation-released" => {
                self.settle(data, "released", "releasedAt", data.get("releasedAt"));
            }
            "ordering.order.pending-payment-recorded" => self.status = Some("pending-payment"),
            "ordering.order.ready-for-fulfillment-recorded" => {
                self.status = Some("ready-for-fulfillment");
            }
            CANCELLED => self.status = Some("cancelled"),
            _ => return None,
        }
        Some(())
    }

    /// Gives every request the fact names its next status and one more member.
    fn settle(
        &mut self,
        data: &Map<String, Value>,
        status: &str,
        key: &str,
        value: Option<&Value>,
    ) {
        const ID: &str = "reservationRequestId";
        for request in &mut self.requests {
            if same(request.get(ID), data.get(ID)) {
                put(request, key, value);
                put(request, "status", Some(&status.into()));
            }
        }
    }
}

/// A created order's reservation request. A null one throws.
fn requested(stored: &Value) -> Option<Map<String, Value>> {
    if stored.is_null() {
        return None;
    }
    let mut request = Map::new();
    for key in [
        "reservationRequestId",
        "inventoryItemId",
        "sellerAccountId",
        "quantity",
    ] {
        put(&mut request, key, stored.get(key));
    }
    let hold = stored.get("holdId").unwrap_or(&Value::Null);
    put(&mut request, "holdId", Some(hold));
    put(&mut request, "status", Some(&"pending".into()));
    put(&mut request, "rejectionReason", Some(&Value::Null));
    put(&mut request, "releasedAt", Some(&Value::Null));
    Some(request)
}

/// `state.shippingDestinationSnapshot?.email?.trim() || null`. `None` is a
/// throw: an email that is not text has no `trim`.
fn buyer_email(destination: Option<&Value>) -> Option<Value> {
    Some(match destination.and_then(|stored| stored.get("email")) {
        None | Some(Value::Null) => Value::Null,
        Some(email) => match js::trim(email.as_str()?) {
            "" => Value::Null,
            email => email.into(),
        },
    })
}

/// The payload of the `ordering.order.cancelled` event `CancelOrder` decides
/// for an order's complete history, or `None` for an order already cancelled.
pub fn decide(history: &[Fact], cancel: &Cancel) -> Result<Option<Value>, Stop> {
    let mut order = Order::default();
    for event in history {
        order.evolve(event).ok_or(Stop::Poison)?;
    }
    if !order.known {
        return Err(Stop::Poison);
    }
    if order.status == Some("cancelled") {
        return Ok(None);
    }
    // Every other status an order has once created can be cancelled.
    cancelled(&order, cancel).map(Some).ok_or(Stop::Poison)
}

fn cancelled(order: &Order, cancel: &Cancel) -> Option<Value> {
    let at = js::trim(cancel.at.as_ref()?.as_str()?);
    if at.is_empty() {
        return None;
    }
    let mut data = Map::new();
    put(&mut data, "orderId", order.id.as_ref());
    put(&mut data, "cancelledAt", Some(&at.into()));
    put(&mut data, "reason", Some(&cancel.reason.into()));
    let email = buyer_email(order.destination.as_ref())?;
    put(&mut data, "buyerEmail", Some(&email));
    put(&mut data, "buyerAccountId", order.buyer.as_ref());
    put(
        &mut data,
        "statusBeforeCancellation",
        Some(&order.status?.into()),
    );
    let requests = order.requests.iter().cloned().map(Value::Object).collect();
    put(
        &mut data,
        "reservationRequests",
        Some(&Value::Array(requests)),
    );
    Some(Value::Object(data))
}
