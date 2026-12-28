//! What a shipment that left takes out of its seller's stock: the rules of
//! `buildOrderDispatchWorkflowHandlers` and `consumeInventoryHoldAtomically`.
use crate::{Decision, Fact, HOLD_CONSUMED, Stop, hold, stock};
use chase_sets_projection_runner::{
    Cascades, Replay,
    time::{self, Parsed},
};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub const SHIPMENT: &str = "fulfillment.shipment.created";
/// How a shipment leaves, and the time each fact names. One in exception can be
/// delivered or returned without a recorded dispatch.
const LEFT: [(&str, &str); 3] = [
    ("fulfillment.shipment.dispatched", "dispatchedAt"),
    ("fulfillment.shipment.delivered", "deliveredAt"),
    ("fulfillment.shipment.returned", "returnedAt"),
];
pub const TYPES: [&str; 4] = [SHIPMENT, LEFT[0].0, LEFT[1].0, LEFT[2].0];

const ADJUSTED: &str = "inventory.item.adjusted";
/// Part of what a stored consumption is, so it is never reworded.
const REASON: &str = "Order shipped";

pub const REPLAY: Replay = Replay {
    subscription: "inventory.order-dispatch-workflow",
    projection: "inventory-order-dispatch-workflow",
    source: "fulfillment",
    target: "inventory",
    version: 1,
    revision: 1,
    checkpoint: "inventory-order-dispatch-workflow:fulfillment:v1",
    lease: "projection-group:inventory.inventory-order-dispatch-workflow",
    event_types: &TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "order dispatch rejected",
    interrupted: "order dispatch transaction interrupted",
};

/// When the shipment left, as `new Date(...).toISOString()` writes it, or `None`
/// for its creation, which takes nothing out.
pub fn left(row: &Fact) -> Result<Option<String>, Stop> {
    if !row.payload.is_object() {
        return Err(Stop::Data);
    }
    let Some((_, named)) = LEFT.iter().find(|(kind, _)| *kind == row.kind) else {
        return Ok(None);
    };
    let ms = match row.payload.get(*named) {
        None => return Err(Stop::Poison),
        Some(Value::Null) => 0,
        Some(Value::String(text)) => match time::parse(text) {
            Parsed::Ms(ms) => ms,
            Parsed::NaN => return Err(Stop::Poison),
            Parsed::Unknown => return Err(Stop::Shape),
        },
        Some(_) => return Err(Stop::Shape),
    };
    time::iso(ms).ok_or(Stop::Shape).map(Some)
}

/// `readShippedOrder`: the order a shipment is for and its seller, from its
/// creation. Not every later fact names both.
pub fn order(history: &[Fact]) -> Result<(&str, &str), Stop> {
    let created = history.iter().find(|fact| fact.kind == SHIPMENT);
    let data = &created.ok_or(Stop::Poison)?.payload;
    match (data["orderId"].as_str(), data["sellerAccountId"].as_str()) {
        // `withInventoryMutationTargetAccount` asks for an account.
        (Some(order), Some(seller)) if !seller.is_empty() => Ok((order, seller)),
        _ => Err(Stop::Poison),
    }
}

/// An active hold that keeps stock for an order.
#[derive(Debug, PartialEq)]
pub struct Leaving<'a> {
    pub item: &'a str,
    pub quantity: i64,
    source: &'a Value,
}

/// The seller's hold as the workflow finds it, or `None` when it has nothing to
/// take out: it ended, serves no order or is another seller's.
pub fn leaving<'a>(history: &'a [Fact], seller: &str) -> Result<Option<Leaving<'a>>, Stop> {
    let Some(hold) = hold(history)?
        .filter(|hold| *hold.account == seller && hold.ended.is_none() && hold.purpose == "order")
    else {
        return Ok(None);
    };
    let item = hold.item.as_str().filter(|item| !item.is_empty());
    if hold.source.is_null() {
        return Err(Stop::Poison);
    }
    Ok(Some(Leaving {
        item: item.ok_or(Stop::Poison)?,
        quantity: stock::quantity(hold.quantity)?,
        source: hold.source,
    }))
}

/// One of the two events a consumption writes.
#[derive(Debug, PartialEq)]
pub struct Write {
    pub stream: String,
    pub loaded: i64,
    pub event: Decision,
    /// Names the other one.
    pub metadata: Value,
}

impl Leaving<'_> {
    /// The item's lower total and the hold's end, in the order they are written.
    /// `item` and `hold` are the versions they were loaded at.
    pub fn consume(&self, id: &str, at: &str, item: i64, hold: i64) -> [Write; 2] {
        let (item_stream, hold_stream) = (
            format!("inventory.item-{}", self.item),
            format!("inventory.hold-{id}"),
        );
        let pair = format!("inventory-consumption:{id}:{}:{}", hold + 1, item + 1);
        let paired = |stream: &str, loaded: i64| {
            json!({ "inventoryConsumptionPair": {
                "pairId": pair,
                "pairedStreamId": stream,
                "pairedStreamVersion": loaded + 1,
            }})
        };
        let [of_item, of_hold] = [paired(&hold_stream, hold), paired(&item_stream, item)];
        [
            Write {
                stream: item_stream,
                loaded: item,
                event: Decision {
                    kind: ADJUSTED,
                    payload: json!({
                        "itemId": self.item,
                        "quantityDelta": -self.quantity,
                        "reason": "Stock consumed",
                        "reasonCode": "sale-consumed",
                        "sourceRef": self.source,
                    }),
                },
                metadata: of_item,
            },
            Write {
                stream: hold_stream,
                loaded: hold,
                event: Decision {
                    kind: HOLD_CONSUMED,
                    payload: json!({
                        "holdId": id,
                        "consumedAt": at,
                        "consumptionReason": REASON,
                        "sourceRef": self.source,
                    }),
                },
                metadata: of_hold,
            },
        ]
    }
}
