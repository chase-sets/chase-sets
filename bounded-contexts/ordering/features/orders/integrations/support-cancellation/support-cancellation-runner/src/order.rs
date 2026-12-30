//! Ordering's order as its commands read it: `evolveOrderingOrder` over a
//! stored stream, and the parts of `decideOrderingOrder` two reactions share.
use crate::CANCELLED;
use chase_sets_projection_runner::{Fact, js};
use serde_json::{Map, Value};

/// The stream a fact's `orderId` names: the text of `ordering.order-<orderId>`.
/// `None` for an array or object, which JavaScript would render another way.
pub fn stream(data: &Map<String, Value>) -> Option<String> {
    let order = match data.get("orderId") {
        None => "undefined".to_owned(),
        Some(Value::String(id)) => id.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return None,
        Some(scalar) => js::stringify(scalar),
    };
    Some(format!("ordering.order-{order}"))
}

/// The members of `OrderingOrderState` the commands read. An absent member is
/// JavaScript's undefined, which `JSON.stringify` leaves out.
#[derive(Default)]
pub struct Order {
    /// Whether `orderId` is anything but null.
    pub known: bool,
    pub id: Option<Value>,
    buyer: Option<Value>,
    destination: Option<Value>,
    pub requests: Vec<Map<String, Value>>,
    pub status: Option<&'static str>,
    /// Since when the order awaits its payment.
    pub pending: Option<Value>,
}

/// `===` between two stored values: an array or object equals only itself.
pub fn same(left: Option<&Value>, right: Option<&Value>) -> bool {
    match (left, right) {
        (None, None) => true,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::Array(_) | Value::Object(_)), _) => false,
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

/// Sets a member, or removes it for undefined.
pub fn put(fields: &mut Map<String, Value>, key: &str, value: Option<&Value>) {
    match value {
        Some(value) => fields.insert(key.to_owned(), value.clone()),
        None => fields.remove(key),
    };
}

impl Order {
    /// The order after its complete history. `None` is a throw.
    pub fn fold(history: &[Fact]) -> Option<Self> {
        let mut order = Self::default();
        for event in history {
            order.evolve(event)?;
        }
        Some(order)
    }

    /// The payload of an `ordering.order.cancelled` event that names these
    /// requests. `None` is a throw.
    pub fn cancelled(
        &self,
        at: &str,
        reason: &str,
        requests: &[Map<String, Value>],
    ) -> Option<Value> {
        let mut data = Map::new();
        put(&mut data, "orderId", self.id.as_ref());
        put(&mut data, "cancelledAt", Some(&at.into()));
        put(&mut data, "reason", Some(&reason.into()));
        let email = buyer_email(self.destination.as_ref())?;
        put(&mut data, "buyerEmail", Some(&email));
        put(&mut data, "buyerAccountId", self.buyer.as_ref());
        let before = self.status?;
        put(&mut data, "statusBeforeCancellation", Some(&before.into()));
        let requests = requests.iter().cloned().map(Value::Object).collect();
        let requests = Value::Array(requests);
        put(&mut data, "reservationRequests", Some(&requests));
        Some(Value::Object(data))
    }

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
                    pending: None,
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
            "ordering.order.pending-payment-recorded" => {
                self.status = Some("pending-payment");
                self.pending = data.get("pendingPaymentAt").cloned();
            }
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
