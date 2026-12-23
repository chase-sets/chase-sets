//! A shipment as the two source projections' commands read it: the parts of
//! `evolveFulfillmentShipment` a cancellation depends on, the `CancelShipment`
//! branch a signal takes, and the id an order's fact gives its shipment.
use crate::{
    Stop,
    admission::{Admissions, COMMITTED, Phase, REJECTED, RELEASED, RESERVED},
    text,
};
use chase_sets_projection_runner::{
    Fact, js,
    time::{Parsed, parse},
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub const CREATED: &str = "fulfillment.shipment.created";
pub const CANCELLED: &str = "fulfillment.shipment.cancelled";
pub const CONFLICT: &str = "fulfillment.shipment.cancellation-conflict-recorded";

/// What cancels a shipment beside its seller.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Origin {
    OrderCancelled,
    FraudWarning,
}

impl Origin {
    fn text(self) -> &'static str {
        match self {
            Self::OrderCancelled => "order-cancelled",
            Self::FraudWarning => "payment-fraud-warning",
        }
    }
}

/// The `cancelShipmentForCancelledOrder` call a fact makes.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Cancel<'a> {
    pub order: Option<&'a Value>,
    pub at: Option<&'a Value>,
    pub reason: &'a Value,
    pub origin: Origin,
}

/// One event the command decides.
#[derive(Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

pub fn stream(shipment: &str) -> String {
    format!("fulfillment.shipment-{shipment}")
}

/// `deterministicShipmentId`: the low 130 bits of the digest's first 17 bytes
/// in Crockford's base 32.
pub fn source_id(event: &str, order: &str) -> String {
    const DIGITS: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
    let digest = Sha256::digest(format!("shipment-source/v1\n{event}\n{order}"));
    let bytes = &digest[..17];
    let mut id = "shp_".to_owned();
    for digit in 0..26 {
        let bit = 6 + digit * 5;
        let next = bytes.get(bit / 8 + 1).copied().unwrap_or(0);
        let window = u16::from_be_bytes([bytes[bit / 8], next]);
        id.push(char::from(
            DIGITS[usize::from(window >> (11 - bit % 8)) & 31],
        ));
    }
    id
}

/// `ensureIsoTimestamp`: the trimmed text of a time `Date.parse` reads.
pub fn iso_text(value: Option<&Value>) -> Result<&str, Stop> {
    let at = value.and_then(Value::as_str).map(js::trim);
    let at = at.filter(|at| !at.is_empty()).ok_or(Stop::Poison)?;
    match parse(at) {
        Parsed::Ms(_) => Ok(at),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Time),
    }
}

/// The members of `FulfillmentShipmentState` a cancellation reads. An absent
/// one is JavaScript's undefined, which `JSON.stringify` leaves out.
#[derive(Clone, Debug)]
pub struct Shipment {
    id: Option<Value>,
    order: Option<Value>,
    buyer: Option<Value>,
    seller: Option<Value>,
    status: Option<&'static str>,
    /// `postageProviderLabelId`
    label: Option<Value>,
    /// Each conflict's order and origin.
    conflicts: Vec<(Option<Value>, Option<Value>)>,
    admissions: Admissions,
}

impl Default for Shipment {
    /// `initialFulfillmentShipmentState`
    fn default() -> Self {
        let null = Some(Value::Null);
        Self {
            id: null.clone(),
            order: null.clone(),
            buyer: null.clone(),
            seller: null.clone(),
            status: None,
            label: null,
            conflicts: Vec::new(),
            admissions: Admissions::default(),
        }
    }
}

impl Shipment {
    /// The shipment after its complete history.
    pub fn fold(history: &[Fact]) -> Result<Self, Stop> {
        let mut shipment = Self::default();
        for event in history {
            shipment.evolve(&event.kind, &event.payload)?;
        }
        Ok(shipment)
    }

    pub fn id(&self) -> Option<&Value> {
        self.id.as_ref()
    }

    pub fn order(&self) -> Option<&Value> {
        self.order.as_ref()
    }

    /// `Boolean(state.sellerAccountId)`
    pub fn has_seller(&self) -> bool {
        self.seller
            .as_ref()
            .is_some_and(|seller| !seller.is_null() && truthy(seller))
    }

    pub fn status(&self) -> Option<&'static str> {
        self.status
    }

    pub fn has_conflicts(&self) -> bool {
        !self.conflicts.is_empty()
    }

    pub fn admissions(&self) -> &Admissions {
        &self.admissions
    }

    /// `String(state.orderId) !== params.orderId`, which throws: another
    /// order, or one the fact does not name as a text.
    pub fn belongs_to(&self, order: Option<&Value>) -> Result<(), Stop> {
        let own = text(self.order.as_ref())?;
        if order.and_then(Value::as_str) != Some(own.as_str()) {
            return Err(Stop::Poison);
        }
        Ok(())
    }

    /// `CancelShipment` with a cancellation signal: the event it decides, or
    /// `None` where it decides nothing. The caller has compared the order.
    pub fn cancel(&self, cancel: &Cancel<'_>) -> Result<Option<Decision>, Stop> {
        let phase = self.admissions.phase();
        if cancel.origin == Origin::OrderCancelled && phase == Some(Phase::Reserved) {
            return Err(Stop::Busy);
        }
        let null = Some(&Value::Null);
        let Some(status) = self.status.filter(|_| self.id.as_ref() != null) else {
            return Ok(None);
        };
        self.is_bound()?;
        if status == "cancelled" {
            return Ok(None);
        }
        // `===`: an order stored as anything but the text the fact names.
        if !self.order.as_ref().is_some_and(Value::is_string) || self.order.as_ref() != cancel.order
        {
            return Err(Stop::Poison);
        }
        let origin = Value::from(cancel.origin.text());
        if self.conflicts.iter().any(|(order, by)| {
            order.as_ref() == self.order.as_ref() && by.as_ref() == Some(&origin)
        }) {
            return Ok(None);
        }
        let grouped = matches!(phase, Some(Phase::Reserved | Phase::Committed));
        if status == "awaiting-package" && !grouped {
            return Ok(Some(self.cancelled(iso_text(cancel.at)?)));
        }
        let (status, reason) = (status.into(), Some(cancel.reason));
        Ok(Some(self.decided(
            CONFLICT,
            [
                ("reason", reason),
                ("shipmentStatus", Some(&status)),
                ("origin", Some(&origin)),
            ],
        )))
    }

    /// `CancelShipment` without a signal, of a shipment no order group holds:
    /// the event it decides, or `None` where it decides nothing. One that is
    /// being packed needs its order's cancellation conflict.
    pub fn cancel_unsignalled(&self, at: &str) -> Result<Option<Decision>, Stop> {
        let null = Some(&Value::Null);
        let Some(status) = self.status.filter(|_| self.id.as_ref() != null) else {
            return Ok(None);
        };
        self.is_bound()?;
        if status == "cancelled" {
            return Ok(None);
        }
        let origin = Value::from(Origin::OrderCancelled.text());
        let resolves = matches!(status, "packing" | "awaiting-label")
            && self.conflicts.iter().any(|(order, by)| {
                order.as_ref() == self.order.as_ref() && by.as_ref() == Some(&origin)
            });
        if status != "awaiting-package" && !resolves {
            return Err(Stop::Poison);
        }
        Ok(Some(self.cancelled(at)))
    }

    /// A cancellation asserts that the shipment names its order and accounts.
    fn is_bound(&self) -> Result<(), Stop> {
        let null = Some(&Value::Null);
        let named = [&self.order, &self.buyer, &self.seller];
        if named.iter().any(|member| member.as_ref() == null) {
            return Err(Stop::Poison);
        }
        Ok(())
    }

    fn cancelled(&self, at: &str) -> Decision {
        self.decided(
            CANCELLED,
            [
                ("buyerAccountId", self.buyer.as_ref()),
                ("sellerAccountId", self.seller.as_ref()),
                ("cancelledAt", Some(&at.into())),
            ],
        )
    }

    /// An event of this shipment and its order. An undefined member is left out.
    fn decided(&self, kind: &'static str, own: [(&str, Option<&Value>); 3]) -> Decision {
        let shared = [
            ("shipmentId", self.id.as_ref()),
            ("orderId", self.order.as_ref()),
        ];
        let members = shared.into_iter().chain(own);
        let payload = members
            .filter_map(|(name, value)| Some((name.to_owned(), value?.clone())))
            .collect();
        Decision { kind, payload }
    }

    /// `evolveFulfillmentShipment`. A type the aggregate does not know throws.
    pub fn evolve(&mut self, kind: &str, payload: &Value) -> Result<(), Stop> {
        // The incumbent's stream read throws on a payload that is not an
        // object, whatever its type, before it folds anything.
        let data = payload.as_object().ok_or(Stop::Poison)?;
        let of = |name: &str| data.get(name).cloned();
        self.status = Some(match kind {
            RESERVED | REJECTED | COMMITTED | RELEASED => {
                return self.admit(kind, data).ok_or(Stop::Poison);
            }
            CREATED => {
                check_lines(data.get("lines"))?;
                *self = Self {
                    id: of("shipmentId"),
                    order: of("orderId"),
                    buyer: of("buyerAccountId"),
                    seller: of("sellerAccountId"),
                    status: None,
                    label: Some(Value::Null),
                    conflicts: Vec::new(),
                    admissions: Admissions::default(),
                };
                "awaiting-package"
            }
            "fulfillment.shipment.packing-started" => "packing",
            "fulfillment.shipment.packing-line-confirmed"
            | "fulfillment.shipment.packing-line-unconfirmed"
            | "fulfillment.shipment.packing-line-quantity-set"
            | "fulfillment.shipment.label-purchase-failed"
            | "fulfillment.csat-outcome-fact.v1" => return Ok(()),
            "fulfillment.shipment.package-prepared" => "awaiting-label",
            "fulfillment.shipment.label-attached" => {
                self.label = of("postageProviderLabelId");
                "label-attached"
            }
            "fulfillment.shipment.label-voided" => refunded(data),
            "fulfillment.shipment.label-refund-status-recorded" => {
                // A refund that names no label is the current one's.
                let named = data
                    .get("postageProviderLabelId")
                    .filter(|label| label.is_string());
                if named.is_some() && named != self.label.as_ref() {
                    return Ok(());
                }
                refunded(data)
            }
            CANCELLED => "cancelled",
            CONFLICT => {
                self.conflicts.push((of("orderId"), of("origin")));
                return Ok(());
            }
            "fulfillment.shipment.dispatched" => "dispatched",
            "fulfillment.shipment.delivered" => "delivered",
            "fulfillment.shipment.returned" => "returned",
            "fulfillment.shipment.exception-raised" => "exception",
            _ => return Err(Stop::Poison),
        });
        Ok(())
    }

    fn admit(&mut self, kind: &str, data: &Map<String, Value>) -> Option<()> {
        let own = data.get("anchorShipmentId") == self.id.as_ref()
            && data.get("anchorOrderId") == self.order.as_ref();
        let open = self.status == Some("awaiting-package") && self.conflicts.is_empty();
        own.then(|| self.admissions.take(kind, data, open))?
    }
}

/// `shipmentStatusFromRefundStatus`: a rejected refund keeps the label.
fn refunded(data: &Map<String, Value>) -> &'static str {
    if data.get("refundStatus").and_then(Value::as_str) == Some("rejected") {
        "label-attached"
    } else {
        "awaiting-label"
    }
}

/// What `normalizeShipmentLines` throws on in a stored creation. No command
/// here reads a line it accepts.
fn check_lines(stored: Option<&Value>) -> Result<(), Stop> {
    let lines = stored.and_then(Value::as_array).ok_or(Stop::Poison)?;
    if lines.is_empty() {
        return Err(Stop::Poison);
    }
    lines.iter().try_for_each(check_line)
}

fn check_line(line: &Value) -> Result<(), Stop> {
    let given = |name: &str| line.get(name).filter(|value| !value.is_null());
    let whole = |value: &Value| value.as_f64().filter(|n| n.fract() == 0.0);
    let quantity = given("quantity").and_then(whole).filter(|n| *n > 0.0);
    let quantity = quantity.ok_or(Stop::Poison)?;
    let confirmed = given("packingConfirmedAt").filter(|value| truthy(value));
    if confirmed.is_some() {
        iso_text(confirmed)?;
    }
    if let Some(packed) = given("packingConfirmedQuantity") {
        let packed = whole(packed).filter(|n| (0.0..=quantity).contains(n));
        packed.ok_or(Stop::Poison)?;
    }
    for name in ["orderLineId", "catalogItemId", "productId", "itemTitle"] {
        let stored = given(name).and_then(Value::as_str).map(js::trim);
        stored.filter(|text| !text.is_empty()).ok_or(Stop::Poison)?;
    }
    if ["itemSubtitle", "productSummary"]
        .iter()
        .any(|name| given(name).is_some_and(|value| !value.is_string()))
    {
        return Err(Stop::Poison);
    }
    Ok(())
}

/// JavaScript's `ToBoolean` of a value that is not null.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}
