//! What a seller does to a parcel, from the first line packed to its delivery or return, as
//! `domain.ts` decides it.

use crate::{
    Row,
    recovery::{payload, said},
};
use chase_sets_api_mounts::Failed;
use chase_sets_event_store::NewEvent;
use chase_sets_fulfillment_order_source_runner::{
    admission::Phase,
    shipment::{CONFLICT, CREATED, Shipment},
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

const ORDER: &str = "orderId";
const BUYER: &str = "buyerAccountId";
const SELLER: &str = "sellerAccountId";
const DESTINATION: &str = "shippingDestinationSnapshot";

/// `ShipmentAdmissionBusyError`
pub const BUSY: &str = "Shipment Group admission is busy; retry after release.";
const NEVER_CREATED: &str = "Shipment must be created first.";
const ANOTHER_LINE: &str = "Shipment line must belong to this shipment.";

const EXCEPTIONS: [&str; 5] = [
    "carrier-delay",
    "damaged-package",
    "lost-in-transit",
    "return-to-sender",
    "other",
];

/// One change, with what its caller gave for it.
#[derive(Clone, Debug, PartialEq)]
pub enum Command {
    Start,
    Confirm(String),
    Unconfirm(String),
    SetQuantity(String, f64),
    Pack(f64),
    Dispatch,
    Deliver,
    Return(Option<String>),
    Except { kind: String, notes: Option<String> },
    Cancel,
}

impl Command {
    /// What it is called in the receipt of an attempt, and the status such a receipt has when it
    /// changed something.
    pub fn names(&self) -> (&'static str, &'static str) {
        match self {
            Self::Start => ("start-packing", "packing"),
            Self::Confirm(_) => ("confirm-packing-line", "confirmed"),
            Self::Unconfirm(_) => ("unconfirm-packing-line", "unconfirmed"),
            Self::SetQuantity(..) => ("set-packing-line-quantity", "quantity-set"),
            Self::Pack(_) => ("prepare-package", "packed"),
            Self::Dispatch => ("dispatch-shipment", "dispatched"),
            Self::Deliver => ("deliver-shipment", "delivered"),
            Self::Return(_) => ("return-shipment", "returned"),
            Self::Except { .. } => ("raise-shipment-exception", "exception-raised"),
            Self::Cancel => ("cancel-shipment", "cancelled"),
        }
    }

    /// Whether it takes the parcel further, which a dispute of the payment does not allow.
    pub fn goes_on(&self) -> bool {
        matches!(
            self,
            Self::Start
                | Self::Confirm(_)
                | Self::SetQuantity(..)
                | Self::Pack(_)
                | Self::Dispatch
                | Self::Deliver
        )
    }

    /// The line it is about.
    pub fn target(&self) -> Option<&str> {
        match self {
            Self::Confirm(line) | Self::Unconfirm(line) | Self::SetQuantity(line, _) => Some(line),
            _ => None,
        }
    }

    /// The rest of what an attempt with the same key must ask for again.
    pub fn request(&self) -> Value {
        match self {
            Self::SetQuantity(_, quantity) => json!({ "confirmedQuantity": number(*quantity) }),
            Self::Pack(count) => json!({ "packageCount": number(*count) }),
            Self::Return(reason) => json!({ "reason": reason }),
            Self::Except { kind, notes } => json!({ "exceptionType": kind, "notes": notes }),
            _ => json!({}),
        }
    }
}

/// A number as `JSON.stringify` writes it: none for one without a value, and no fraction for a whole one.
pub fn number(value: f64) -> Value {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    if value.fract() == 0.0 && value.abs() <= SAFE {
        return (value as i64).into();
    }
    value.into()
}

/// Why a change was not decided.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Refusal {
    /// A `FulfillmentDomainError`. Its words choose the reason its caller is told.
    Rule(&'static str),
    /// An order group holds the parcel for now, so the attempt is not over.
    Busy,
}

impl Refusal {
    /// `stableFailureReason`
    pub fn reason(words: &str) -> &'static str {
        let words = words.to_lowercase();
        let says = |any: &[&str]| any.iter().any(|word| words.contains(word));
        if says(&["quantity", "line"]) {
            "inventory-mismatch"
        } else if says(&["cancel"]) {
            "shipment-cancelled"
        } else if says(&["closed", "already"]) {
            "closed-state"
        } else {
            "validation-failed"
        }
    }
}

fn is(holds: bool, or: &'static str) -> Result<(), Refusal> {
    if holds {
        Ok(())
    } else {
        Err(Refusal::Rule(or))
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Line {
    id: Option<Value>,
    quantity: f64,
    /// `packingConfirmedQuantity`. None is something that is no number.
    packed: Option<f64>,
}

impl Line {
    /// `normalizeShipmentLines`, of a line the shipment took.
    fn of(line: &Value) -> Self {
        let quantity = line["quantity"].as_f64().unwrap_or(f64::NAN);
        let was_confirmed = line["packingConfirmedAt"]
            .as_str()
            .is_some_and(|at| !at.is_empty());
        let packed = match &line["packingConfirmedQuantity"] {
            Value::Null if was_confirmed => Some(quantity),
            Value::Null => Some(0.0),
            packed => packed.as_f64(),
        };
        Self {
            id: line.get("lineId").cloned(),
            quantity,
            packed,
        }
    }
}

/// A shipment as the changes here read it.
#[derive(Clone, Debug, Default)]
pub struct Parcel {
    lifecycle: Shipment,
    /// What it was created with.
    created: Option<Map<String, Value>>,
    lines: Vec<Line>,
    /// `packageStatus === "packed"`, which a label that is given back leaves as it is.
    is_packed: bool,
    /// None is a label stored without one.
    tracking: Option<Value>,
    /// Whether its order was cancelled while it was being packed.
    is_called_off: bool,
    /// Whether it was sent, whatever became of it since.
    has_left: bool,
}

impl Parcel {
    pub fn of(events: &[Row]) -> Result<Self, Failed> {
        let unknown = || Failed("a stored event is not one of a shipment".into());
        let mut parcel = Self {
            tracking: Some(Value::Null),
            ..Self::default()
        };
        for event in events {
            let kind = said(event, "event_type").map_err(|_| unknown())?;
            let data = payload(event);
            let evolved = parcel.lifecycle.evolve(kind, data);
            evolved.map_err(|_| unknown())?;
            parcel.take(kind, data);
        }
        Ok(parcel)
    }

    /// `evolveFulfillmentShipment`, of what [`Shipment`] does not keep.
    fn take(&mut self, kind: &str, data: &Value) {
        let line = data.get("lineId");
        match kind {
            CREATED => {
                self.created = data.as_object().cloned();
                self.lines = data["lines"]
                    .as_array()
                    .map(|lines| lines.iter().map(Line::of).collect())
                    .unwrap_or_default();
                self.is_packed = false;
                self.tracking = Some(Value::Null);
                self.is_called_off = false;
                self.has_left = false;
            }
            "fulfillment.shipment.dispatched" => self.has_left = true,
            CONFLICT => self.is_called_off |= data["origin"] == "order-cancelled",
            "fulfillment.shipment.packing-started" => self.is_packed = false,
            "fulfillment.shipment.package-prepared" => self.is_packed = true,
            "fulfillment.shipment.label-attached" => {
                self.tracking = data.get("trackingIdentifier").cloned();
            }
            "fulfillment.shipment.packing-line-confirmed" => {
                self.pack(line, |line| Some(line.quantity));
            }
            "fulfillment.shipment.packing-line-unconfirmed" => self.pack(line, |_| Some(0.0)),
            "fulfillment.shipment.packing-line-quantity-set" => {
                self.pack(line, |_| data["confirmedQuantity"].as_f64());
            }
            _ => {}
        }
    }

    fn pack(&mut self, id: Option<&Value>, packed: impl Fn(&Line) -> Option<f64>) {
        for line in &mut self.lines {
            if line.id.as_ref() == id {
                line.packed = packed(line);
            }
        }
    }

    pub fn status(&self) -> Option<&'static str> {
        self.lifecycle.status()
    }

    /// Whether an order group holds it, or is about to.
    pub fn is_held(&self) -> bool {
        let phase = self.lifecycle.admissions().phase();
        matches!(phase, Some(Phase::Reserved | Phase::Committed))
    }

    /// The order a dispute of its payment can hold here: none once the parcel has left or was cancelled.
    pub fn held_order(&self) -> Option<&str> {
        let is_here = !self.has_left && self.status() != Some("cancelled");
        let order = self.lifecycle.order().and_then(Value::as_str);
        order.filter(|order| is_here && !order.is_empty())
    }

    pub fn is_called_off(&self) -> bool {
        self.is_called_off
    }

    /// What it was created with under a name. Of nothing that was created every member is null.
    fn given(&self, name: &str) -> Option<&Value> {
        match &self.created {
            None => Some(&Value::Null),
            Some(created) => created.get(name),
        }
    }

    fn has(&self, name: &str, or: &'static str) -> Result<(), Refusal> {
        is(self.given(name) != Some(&Value::Null), or)
    }

    fn line(&self, id: &str) -> Result<&Line, Refusal> {
        let mut lines = self.lines.iter();
        let line = lines.find(|line| line.id.as_ref().is_some_and(|of| of == id));
        line.ok_or(Refusal::Rule(ANOTHER_LINE))
    }

    /// An event with these of the members the shipment was created with, and its own.
    fn event(&self, kind: &'static str, of: &[&str], own: Value) -> NewEvent {
        let mut payload = Map::new();
        for name in [&["shipmentId"], of].concat() {
            if let Some(value) = self.given(name) {
                payload.insert(name.to_owned(), value.clone());
            }
        }
        if let Value::Object(own) = own {
            payload.extend(own);
        }
        NewEvent {
            kind,
            payload: payload.into(),
            metadata: Value::Null,
        }
    }

    /// The same with the parcel's tracking number, where its label has one.
    fn tracked(&self, kind: &'static str, of: &[&str], own: Value) -> NewEvent {
        let mut event = self.event(kind, of, own);
        if let Some(tracking) = &self.tracking {
            event.payload["trackingIdentifier"] = tracking.clone();
        }
        event
    }

    /// `decideFulfillmentShipment`: the event of a change, or none where nothing changes.
    pub fn decide(&self, command: &Command, at: &str) -> Result<Option<NewEvent>, Refusal> {
        let needs_it_free = matches!(
            command,
            Command::Start | Command::Pack(_) | Command::Except { .. } | Command::Cancel
        );
        if needs_it_free && self.is_held() {
            return Err(Refusal::Busy);
        }
        if *command != Command::Cancel {
            self.has("shipmentId", NEVER_CREATED)?;
        }
        let status = self.status().unwrap_or_default();
        let is_under_way = matches!(status, "dispatched" | "exception");
        Ok(Some(match command {
            Command::Start => {
                self.has(
                    ORDER,
                    "Shipment must reference an order before packing starts.",
                )?;
                self.has(
                    BUYER,
                    "Shipment must reference a buyer before packing starts.",
                )?;
                self.has(
                    SELLER,
                    "Shipment must reference a seller before packing starts.",
                )?;
                if status == "packing" {
                    return Ok(None);
                }
                is(
                    status == "awaiting-package",
                    "Only shipments awaiting package preparation can start packing.",
                )?;
                self.event(
                    "fulfillment.shipment.packing-started",
                    &[ORDER, BUYER, SELLER],
                    json!({ "startedAt": at }),
                )
            }
            Command::Confirm(id) => {
                is(
                    status == "packing",
                    "Only shipments in packing can confirm packed lines.",
                )?;
                let line = self.line(id)?;
                if line.packed == Some(line.quantity) {
                    return Ok(None);
                }
                self.event(
                    "fulfillment.shipment.packing-line-confirmed",
                    &[],
                    json!({ "lineId": id, "confirmedAt": at }),
                )
            }
            Command::Unconfirm(id) => {
                is(
                    status == "packing",
                    "Only shipments in packing can clear packed line confirmations.",
                )?;
                if self.line(id)?.packed == Some(0.0) {
                    return Ok(None);
                }
                self.event(
                    "fulfillment.shipment.packing-line-unconfirmed",
                    &[],
                    json!({ "lineId": id, "unconfirmedAt": at }),
                )
            }
            Command::SetQuantity(id, packed) => {
                is(
                    status == "packing",
                    "Only shipments in packing can update packed line quantities.",
                )?;
                let line = self.line(id)?;
                is(
                    packed.fract() == 0.0 && *packed >= 0.0,
                    "Packed quantity must be a non-negative whole number.",
                )?;
                is(
                    *packed <= line.quantity,
                    "Packed quantity cannot exceed the shipment line quantity.",
                )?;
                if line.packed == Some(*packed) {
                    return Ok(None);
                }
                self.event(
                    "fulfillment.shipment.packing-line-quantity-set",
                    &[],
                    json!({
                        "lineId": id,
                        "confirmedQuantity": number(*packed),
                        "confirmedAt": (*packed >= line.quantity).then_some(at),
                        "setAt": at,
                    }),
                )
            }
            Command::Pack(count) => {
                if self.is_packed {
                    return Ok(None);
                }
                is(
                    matches!(status, "awaiting-package" | "packing"),
                    "Only shipments awaiting package preparation or in packing can be packed.",
                )?;
                let mut lines = self.lines.iter();
                is(
                    lines.all(|line| line.packed == Some(line.quantity)),
                    "Every shipment line must be confirmed before the package can be packed.",
                )?;
                is(
                    count.fract() == 0.0 && *count > 0.0,
                    "Package count must be a positive whole number.",
                )?;
                self.event(
                    "fulfillment.shipment.package-prepared",
                    &[],
                    json!({ "packageCount": number(*count), "preparedAt": at }),
                )
            }
            Command::Dispatch => {
                self.has(ORDER, "Shipment must reference an order before dispatch.")?;
                self.has(BUYER, "Shipment must reference a buyer before dispatch.")?;
                self.has(SELLER, "Shipment must reference a seller before dispatch.")?;
                if status == "dispatched" {
                    return Ok(None);
                }
                is(
                    status == "label-attached",
                    "Only labeled shipments can be dispatched.",
                )?;
                self.tracked(
                    "fulfillment.shipment.dispatched",
                    &[ORDER, BUYER, SELLER],
                    json!({ "dispatchedAt": at }),
                )
            }
            Command::Deliver => {
                self.has(ORDER, "Shipment must reference an order before delivery.")?;
                self.has(BUYER, "Shipment must reference a buyer before delivery.")?;
                self.has(
                    DESTINATION,
                    "Shipment must include a destination before delivery.",
                )?;
                if status == "delivered" {
                    return Ok(None);
                }
                is(
                    is_under_way,
                    "Only dispatched shipments or shipments in exception can be delivered.",
                )?;
                self.tracked(
                    "fulfillment.shipment.delivered",
                    &[ORDER, BUYER, DESTINATION],
                    json!({ "deliveredAt": at }),
                )
            }
            Command::Return(reason) => {
                if status == "returned" {
                    return Ok(None);
                }
                is(
                    is_under_way,
                    "Only dispatched shipments or shipments in exception can be returned.",
                )?;
                self.event(
                    "fulfillment.shipment.returned",
                    &[],
                    json!({ "reason": words(reason.as_deref()), "returnedAt": at }),
                )
            }
            Command::Except { kind, notes } => {
                is(
                    !matches!(status, "delivered" | "returned"),
                    "Delivered or returned shipments cannot enter exception state.",
                )?;
                is(
                    status != "cancelled",
                    "Cancelled shipments cannot enter exception state.",
                )?;
                let kind = js::trim(kind).to_lowercase();
                is(!kind.is_empty(), "Shipment exception type is required.")?;
                is(
                    EXCEPTIONS.contains(&kind.as_str()),
                    "Shipment exception type must be carrier-delay, damaged-package, lost-in-transit, return-to-sender, or other.",
                )?;
                self.event(
                    "fulfillment.shipment.exception-raised",
                    &[],
                    json!({
                        "exceptionType": kind,
                        "notes": words(notes.as_deref()),
                        "raisedAt": at,
                    }),
                )
            }
            Command::Cancel => return self.cancel(at),
        }))
    }

    /// `CancelShipment` by its seller. All it can be refused for has the same reason.
    fn cancel(&self, at: &str) -> Result<Option<NewEvent>, Refusal> {
        let decided = self.lifecycle.cancel_unsignalled(at).map_err(|_| {
            Refusal::Rule("Only shipments with an order cancellation conflict can be cancelled.")
        })?;
        Ok(decided.map(|event| NewEvent {
            kind: event.kind,
            payload: event.payload,
            metadata: Value::Null,
        }))
    }
}

/// `normalizeOptionalText`
fn words(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_fulfillment_order_source_runner::admission::RESERVED;

    const AT: &str = "2026-12-29T00:00:00.000Z";

    fn row(kind: &str, payload: Value) -> Row {
        let kind = if kind.contains('.') {
            kind.to_owned()
        } else {
            format!("fulfillment.shipment.{kind}")
        };
        match json!({ "event_type": kind, "payload": payload }) {
            Value::Object(row) => row,
            _ => unreachable!(),
        }
    }

    fn line(id: &str, quantity: u8, more: &Value) -> Value {
        let mut line = json!({
            "lineId": id,
            "orderLineId": "oln_1",
            "catalogItemId": "cit_1",
            "productId": "product_1",
            "itemTitle": "Charizard",
            "quantity": quantity,
        });
        let more = more.as_object().unwrap().clone();
        line.as_object_mut().unwrap().extend(more);
        line
    }

    fn created() -> Value {
        json!({
            "shipmentId": "shp_1",
            "orderId": "ord_1",
            "buyerAccountId": "acc_2",
            "sellerAccountId": "acc_1",
            "shippingDestinationSnapshot": { "line1": "1 Main St" },
            "lines": [line("spl_1", 2, &json!({})), line("spl_2", 1, &json!({}))],
        })
    }

    fn parcel(steps: &[(&str, Value)]) -> Parcel {
        let steps = steps.iter().map(|(kind, data)| row(kind, data.clone()));
        let events: Vec<Row> = [row("created", created())]
            .into_iter()
            .chain(steps)
            .collect();
        Parcel::of(&events).unwrap()
    }

    fn plain(kind: &str) -> (&str, Value) {
        (kind, json!({}))
    }

    /// What is decided, as the name of its event, `unchanged` or the reason of a refusal.
    fn decided(parcel: &Parcel, command: &Command) -> String {
        match parcel.decide(command, AT) {
            Ok(Some(event)) => event.kind.rsplit('.').next().unwrap().to_owned(),
            Ok(None) => "unchanged".into(),
            Err(Refusal::Rule(words)) => Refusal::reason(words).into(),
            Err(Refusal::Busy) => "busy".into(),
        }
    }

    fn except(kind: &str) -> Command {
        Command::Except {
            kind: kind.into(),
            notes: Some(" late ".into()),
        }
    }

    #[test]
    fn a_dispute_holds_a_parcel_until_it_left_or_was_cancelled() {
        for (steps, is_held) in [
            (vec![], true),
            (
                vec![plain("packing-started"), plain("exception-raised")],
                true,
            ),
            (vec![plain("label-attached"), plain("delivered")], true),
            (vec![plain("dispatched")], false),
            (vec![plain("dispatched"), plain("exception-raised")], false),
            (vec![plain("cancelled")], false),
        ] {
            let held = parcel(&steps);
            assert_eq!(held.held_order(), is_held.then_some("ord_1"), "{steps:?}");
        }
        for (change, goes_on) in [
            (Command::Start, true),
            (Command::Confirm("spl_1".into()), true),
            (Command::SetQuantity("spl_1".into(), 1.0), true),
            (Command::Unconfirm("spl_1".into()), false),
            (Command::Pack(1.0), true),
            (Command::Dispatch, true),
            (Command::Deliver, true),
            (Command::Cancel, false),
            (except("other"), false),
        ] {
            assert_eq!(change.goes_on(), goes_on);
        }
    }

    #[test]
    fn a_change_is_decided_by_how_far_the_parcel_is() {
        let packing = || plain("packing-started");
        let both = || {
            vec![
                packing(),
                ("packing-line-confirmed", json!({ "lineId": "spl_1" })),
                ("packing-line-confirmed", json!({ "lineId": "spl_2" })),
            ]
        };
        let and = |mut before: Vec<(&'static str, Value)>, next: &[&'static str]| {
            before.extend(next.iter().map(|kind| (*kind, json!({}))));
            before
        };
        let called_off = || {
            (
                "cancellation-conflict-recorded",
                json!({ "orderId": "ord_1", "origin": "order-cancelled" }),
            )
        };
        let packed = || and(both(), &["package-prepared"]);
        let labelled = || and(packed(), &["label-attached"]);
        // Started, packed, sent, delivered, returned, held up and cancelled.
        let failed = "validation-failed";
        for (steps, told) in [
            (
                vec![],
                [
                    "packing-started",
                    "inventory-mismatch",
                    failed,
                    failed,
                    failed,
                    "exception-raised",
                    "cancelled",
                ],
            ),
            (
                both(),
                [
                    "unchanged",
                    "package-prepared",
                    failed,
                    failed,
                    failed,
                    "exception-raised",
                    "shipment-cancelled",
                ],
            ),
            (
                vec![packing(), called_off()],
                [
                    "unchanged",
                    "inventory-mismatch",
                    failed,
                    failed,
                    failed,
                    "exception-raised",
                    "cancelled",
                ],
            ),
            (
                packed(),
                [
                    failed,
                    "unchanged",
                    failed,
                    failed,
                    failed,
                    "exception-raised",
                    "shipment-cancelled",
                ],
            ),
            (
                labelled(),
                [
                    failed,
                    "unchanged",
                    "dispatched",
                    failed,
                    failed,
                    "exception-raised",
                    "shipment-cancelled",
                ],
            ),
            (
                and(labelled(), &["dispatched"]),
                [
                    failed,
                    "unchanged",
                    "unchanged",
                    "delivered",
                    "returned",
                    "exception-raised",
                    "shipment-cancelled",
                ],
            ),
            (
                and(labelled(), &["dispatched", "delivered"]),
                [
                    failed,
                    "unchanged",
                    failed,
                    "unchanged",
                    failed,
                    failed,
                    "shipment-cancelled",
                ],
            ),
            (
                and(labelled(), &["dispatched", "returned"]),
                [
                    failed,
                    "unchanged",
                    failed,
                    failed,
                    "unchanged",
                    failed,
                    "shipment-cancelled",
                ],
            ),
            (
                and(vec![], &["cancelled"]),
                [
                    failed,
                    failed,
                    failed,
                    failed,
                    failed,
                    "shipment-cancelled",
                    "unchanged",
                ],
            ),
        ] {
            let parcel = parcel(&steps);
            let asked = [
                Command::Start,
                Command::Pack(1.0),
                Command::Dispatch,
                Command::Deliver,
                Command::Return(None),
                except("other"),
                Command::Cancel,
            ];
            assert_eq!(
                asked.map(|asked| decided(&parcel, &asked)),
                told,
                "{steps:?}"
            );
        }
    }

    #[test]
    fn a_line_is_packed_up_to_its_quantity() {
        let one = || "spl_1".to_owned();
        let begun = parcel(&[plain("packing-started")]);
        let set = |quantity: f64| Command::SetQuantity(one(), quantity);
        for (command, told) in [
            (Command::Confirm(one()), "packing-line-confirmed"),
            (Command::Unconfirm(one()), "unchanged"),
            (set(0.0), "unchanged"),
            (set(-0.0), "unchanged"),
            (set(1.0), "packing-line-quantity-set"),
            (set(2.0), "packing-line-quantity-set"),
            (set(3.0), "inventory-mismatch"),
            (set(0.5), "inventory-mismatch"),
            (set(-1.0), "inventory-mismatch"),
            (set(f64::NAN), "inventory-mismatch"),
            (set(f64::INFINITY), "inventory-mismatch"),
            (Command::Confirm("spl_3".into()), "inventory-mismatch"),
        ] {
            assert_eq!(decided(&begun, &command), told, "{command:?}");
        }
        let done = |quantity: f64| {
            let event = begun.decide(&set(quantity), AT).unwrap().unwrap();
            event.payload
        };
        assert_eq!(
            done(1.0),
            json!({ "shipmentId": "shp_1", "lineId": "spl_1", "confirmedQuantity": 1, "confirmedAt": null, "setAt": AT })
        );
        assert_eq!(done(2.0)["confirmedAt"], AT);
        let some = parcel(&[
            plain("packing-started"),
            (
                "packing-line-quantity-set",
                json!({ "lineId": "spl_1", "confirmedQuantity": 1 }),
            ),
        ]);
        assert_eq!(decided(&some, &set(1.0)), "unchanged");
        assert_eq!(decided(&some, &set(0.0)), "packing-line-quantity-set");
        let undo = Command::Unconfirm(one());
        assert_eq!(decided(&some, &undo), "packing-line-unconfirmed");
        assert_eq!(decided(&parcel(&[]), &undo), "inventory-mismatch");
    }

    #[test]
    fn a_line_may_have_been_packed_when_the_shipment_was_made() {
        for (more, packed) in [
            (json!({}), 0.0),
            (json!({ "packingConfirmedAt": AT }), 2.0),
            (json!({ "packingConfirmedAt": "" }), 0.0),
            (
                json!({ "packingConfirmedAt": AT, "packingConfirmedQuantity": 1 }),
                1.0,
            ),
        ] {
            let line = Line::of(&line("spl_1", 2, &more));
            assert_eq!(line.packed, Some(packed), "{more}");
        }
    }

    #[test]
    fn a_package_has_a_whole_number_of_parts() {
        let all = parcel(&[
            plain("packing-started"),
            ("packing-line-confirmed", json!({ "lineId": "spl_1" })),
            ("packing-line-confirmed", json!({ "lineId": "spl_2" })),
        ]);
        for count in [0.0, -1.0, 1.5, f64::NAN, f64::INFINITY] {
            assert_eq!(decided(&all, &Command::Pack(count)), "validation-failed");
        }
        let packed = all.decide(&Command::Pack(3.0), AT).unwrap().unwrap();
        assert_eq!(
            packed.payload,
            json!({ "shipmentId": "shp_1", "packageCount": 3, "preparedAt": AT })
        );
    }

    #[test]
    fn an_event_names_what_the_shipment_was_made_with() {
        let sent = |tracking: Value| {
            let label = ("label-attached", tracking);
            let parcel = parcel(&[plain("package-prepared"), label]);
            parcel
                .decide(&Command::Dispatch, AT)
                .unwrap()
                .unwrap()
                .payload
        };
        let mut told = json!({
            "shipmentId": "shp_1",
            "orderId": "ord_1",
            "buyerAccountId": "acc_2",
            "sellerAccountId": "acc_1",
            "dispatchedAt": AT,
        });
        assert_eq!(sent(json!({})), told);
        told["trackingIdentifier"] = "9400".into();
        assert_eq!(sent(json!({ "trackingIdentifier": "9400" })), told);

        let away = parcel(&[plain("dispatched")]);
        let of = |command: Command| away.decide(&command, AT).unwrap().unwrap().payload;
        assert_eq!(
            of(Command::Deliver),
            json!({
                "shipmentId": "shp_1",
                "orderId": "ord_1",
                "buyerAccountId": "acc_2",
                "shippingDestinationSnapshot": { "line1": "1 Main St" },
                "trackingIdentifier": null,
                "deliveredAt": AT,
            })
        );
        assert_eq!(
            of(except(" Lost-In-Transit ")),
            json!({ "shipmentId": "shp_1", "exceptionType": "lost-in-transit", "notes": "late", "raisedAt": AT })
        );
        assert_eq!(
            of(Command::Return(Some(" \u{feff}".into()))),
            json!({ "shipmentId": "shp_1", "reason": null, "returnedAt": AT })
        );
        for unknown in ["", " ", "lost"] {
            assert_eq!(decided(&away, &except(unknown)), "validation-failed");
        }
    }

    #[test]
    fn a_shipment_an_order_group_holds_is_left_alone() {
        let reserved = json!({
            "contractVersion": "order-group-admission/v1",
            "requestId": "request-1",
            "sourceGeneration": 1,
            "draftKey": "draft-1",
            "anchorShipmentId": "shp_seed_1",
            "anchorOrderId": "ord_seed_1",
            "proposedMemberOrderId": "ord_seed_2",
            "groupId": "ogr_01ARYZ6S41TSV4RRFFQ69G5FAV",
            "quoteFingerprint": "quote-1",
            "reservedAt": "2026-12-29T00:00:00Z",
            "shipmentVersion": 1,
        });
        let mut made = created();
        made["shipmentId"] = "shp_seed_1".into();
        made["orderId"] = "ord_seed_1".into();
        let events = [row("created", made), row(RESERVED, reserved)];
        let held = Parcel::of(&events).unwrap();
        assert!(held.is_held() && !parcel(&[]).is_held());
        for command in [
            Command::Start,
            Command::Pack(1.0),
            except("other"),
            Command::Cancel,
        ] {
            assert_eq!(decided(&held, &command), "busy", "{command:?}");
        }
        assert_eq!(decided(&held, &Command::Dispatch), "validation-failed");
    }

    #[test]
    fn a_history_nobody_writes_is_not_read() {
        let made = || row("created", created());
        assert!(Parcel::of(&[made(), row("parity-noted", json!({}))]).is_err());
        assert!(Parcel::of(&[row("created", json!({ "lines": [] }))]).is_err());
        // One that began with something else was never created.
        let odd = Parcel::of(&[row("packing-started", json!({}))]).unwrap();
        assert_eq!(decided(&odd, &Command::Start), "validation-failed");
        assert_eq!(decided(&odd, &Command::Cancel), "unchanged");
    }

    #[test]
    fn a_number_is_written_as_javascript_does() {
        for (value, text) in [
            (3.0, "3"),
            (-0.0, "0"),
            (1.5, "1.5"),
            (1e300, "1e+300"),
            (f64::NAN, "null"),
            (f64::NEG_INFINITY, "null"),
        ] {
            assert_eq!(js::stringify(&number(value)), text);
        }
    }
}
