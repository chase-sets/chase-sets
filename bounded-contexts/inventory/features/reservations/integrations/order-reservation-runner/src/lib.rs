//! The leased pass of the Inventory projection that reserves stock for an order
//! and releases it when the order is cancelled, its reset-and-replay recovery
//! and the operator's blocked-stream retry. No bootstrap, readiness or serving
//! change. A created order places or converts one hold for each reservation it
//! asks for, and a cancelled one releases it, or opens a restock decision when
//! the stock has already left. Each command reads whole streams and decides as
//! Inventory's own deciders do. A second group takes a shipped order's units out
//! of stock (see `dispatch`). See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod dispatch;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod receipt;
pub mod stock;
#[cfg(test)]
mod tests;

pub const CREATED: &str = "ordering.order.created";
pub const CANCELLED: &str = "ordering.order.cancelled";
pub const TYPES: [&str; 2] = [CREATED, CANCELLED];

const CLAIMED: &str = "inventory.item.stock-authority-claimed";
const PLACED: &str = "inventory.hold.placed";
const CONVERTED: &str = "inventory.hold.converted";
const HOLD_RELEASED: &str = "inventory.hold.released";
const HOLD_CONSUMED: &str = "inventory.hold.consumed";
const CONFIRMED: &str = "inventory.reservation.confirmed";
const REJECTED: &str = "inventory.reservation.rejected";
const RELEASED: &str = "inventory.reservation.released";
const PENDING: &str = "inventory.restock-decision.pending";
const RECORDED: &str = "inventory.restock-decision.recorded";

const REASON: &str = "Ordering commitment";
const MISSING: &str = "Inventory item not found.";
const INSUFFICIENT: &str = "Holds cannot exceed the available quantity for an inventory item.";

pub const REPLAY: Replay = Replay {
    subscription: "inventory.order-reservation-workflow",
    projection: "inventory-order-reservation-workflow",
    source: "ordering",
    target: "inventory",
    version: 1,
    revision: 1,
    checkpoint: "inventory-order-reservation-workflow:ordering:v1",
    lease: "projection-group:inventory.inventory-order-reservation-workflow",
    event_types: &TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "order reservation rejected",
    interrupted: "order reservation transaction interrupted",
};

pub use dispatch::REPLAY as DISPATCH_REPLAY;

/// The groups this crate runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    /// `inventory-order-reservation-workflow`.
    Reservation,
    /// `inventory-order-dispatch-workflow`.
    Dispatch,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A stored time that this port does not read as `Date.parse` would.
    Shape,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

/// One reservation a created order asks for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Request<'a> {
    pub order: &'a str,
    pub id: &'a str,
    pub seller: &'a str,
    pub item: &'a str,
    pub quantity: i64,
    /// The checkout's hold, as the fact names it. An empty name is none, but
    /// the receipt keeps it.
    hold: Option<&'a str>,
}

/// The reservations a created order asks for, or `None` for another type.
pub fn created(row: &Fact) -> Result<Option<Vec<Request<'_>>>, Stop> {
    let Some(data) = data(row, CREATED)? else {
        return Ok(None);
    };
    let requests = requests(data)?.iter().map(|request| {
        let seller = text(&request["sellerAccountId"])?;
        // `mutations.execute` compares it with its trimmed form.
        if seller.is_empty() || js::trim(seller) != seller {
            return Err(Stop::Poison);
        }
        Ok(Request {
            order: text(&data["orderId"])?,
            id: text(&request["reservationRequestId"])?,
            seller,
            item: text(&request["inventoryItemId"])?,
            quantity: stock::quantity(&request["quantity"])?,
            hold: match &request["holdId"] {
                Value::Null => None,
                hold => Some(text(hold)?),
            },
        })
    });
    requests.collect::<Result<_, _>>().map(Some)
}

/// A cancelled order: its fact, and the ids of the reservations it asked for.
pub type Cancellation<'a> = (&'a Value, Vec<&'a str>);

/// The cancelled order, or `None` for another type. The fact only names the
/// requests: what each one holds is what its reservation confirmed.
pub fn cancelled(row: &Fact) -> Result<Option<Cancellation<'_>>, Stop> {
    let Some(data) = data(row, CANCELLED)? else {
        return Ok(None);
    };
    let ids = requests(data)?
        .iter()
        .map(|request| text(&request["reservationRequestId"]));
    Ok(Some((data, ids.collect::<Result<_, _>>()?)))
}

fn data<'a>(row: &'a Fact, kind: &str) -> Result<Option<&'a Value>, Stop> {
    match &row.payload {
        _ if row.kind != kind => Ok(None),
        data @ Value::Object(_) => Ok(Some(data)),
        _ => Err(Stop::Data),
    }
}

/// What `for (const request of data.reservationRequests ?? [])` visits. Text
/// that is not empty is refused rather than read by character.
fn requests(data: &Value) -> Result<&[Value], Stop> {
    match &data["reservationRequests"] {
        Value::Null => Ok(&[]),
        Value::String(text) if text.is_empty() => Ok(&[]),
        Value::Array(requests) => Ok(requests),
        _ => Err(Stop::Poison),
    }
}

fn text(value: &Value) -> Result<&str, Stop> {
    value.as_str().ok_or(Stop::Poison)
}

/// A name the incumbent asks to be truthy, or `None` when it is not.
fn named(value: &Value) -> Result<Option<&str>, Stop> {
    match value {
        Value::Null => Ok(None),
        value => text(value).map(|text| (!text.is_empty()).then_some(text)),
    }
}

/// `normalizeOptionalText`.
fn optional(value: &Value) -> Result<Option<&str>, Stop> {
    match value {
        Value::Null => Ok(None),
        value => {
            let text = js::trim(text(value)?);
            Ok((!text.is_empty()).then_some(text))
        }
    }
}

/// What the checkout hold a request names is to its order.
#[derive(Debug, PartialEq)]
pub enum Convert {
    /// The order's own already.
    Converted,
    Append(Decision),
    /// Never placed, ended, another order's or for other stock: the request
    /// takes free stock like one that names no hold.
    Unavailable,
}

/// What a request's hold and item allow.
#[derive(Debug, PartialEq)]
pub enum Place {
    /// The item's claim and the hold it is for.
    Append { claim: Decision, placed: Decision },
    /// `RejectInventoryReservation`.
    Reject(Decision),
}

impl Request<'_> {
    /// `request.holdId ?? orderReservationHoldId(...)`, which the receipt and
    /// its result name.
    pub fn target(&self) -> Result<String, Stop> {
        match self.hold {
            Some(hold) => Ok(hold.to_owned()),
            None => self.derived(),
        }
    }

    /// The checkout hold to convert.
    pub fn checkout(&self) -> Option<&str> {
        self.hold.filter(|hold| !hold.is_empty())
    }

    /// `orderReservationHoldId`.
    pub fn derived(&self) -> Result<String, Stop> {
        let id = js::trim(self.id);
        let safe = |c: u8| c.is_ascii_alphanumeric() || c == b'_';
        if id.is_empty() || !id.bytes().all(safe) {
            return Err(Stop::Poison);
        }
        Ok(format!("hld_order_reservation_{id}"))
    }

    /// `sourceRef` as the workflow passes it, which is not trimmed.
    pub fn source(&self) -> Value {
        json!({ "orderId": self.order, "reservationRequestId": self.id })
    }

    /// `normalizeOrderSourceRef` of it.
    fn normalized(&self) -> Value {
        json!({ "orderId": js::trim(self.order), "reservationRequestId": js::trim(self.id) })
    }

    /// The intent both of its receipts record.
    pub fn intent(&self, target: &str) -> Value {
        receipt::placing(
            target,
            self.seller,
            self.item,
            self.quantity,
            &self.source(),
        )
    }

    /// Whether an active hold is already this order's: `already-placed` and
    /// `already-converted` ask the same.
    fn reserved_by(&self, hold: &Hold<'_>) -> bool {
        self.same_stock(hold)
            && hold.purpose == "order"
            && *hold.source == self.source()
            && hold.expires == Some(&Value::Null)
    }

    fn same_stock(&self, hold: &Hold<'_>) -> bool {
        hold.ended.is_none()
            && *hold.account == self.seller
            && *hold.item == self.item
            && stock::whole(hold.quantity) == Some(self.quantity)
    }

    /// `planConvertCheckoutHold`.
    pub fn convert(&self, history: &[Fact], now: &str) -> Result<Convert, Stop> {
        let Some(hold) = hold(history)? else {
            return Ok(Convert::Unavailable);
        };
        if self.reserved_by(&hold) {
            return Ok(Convert::Converted);
        }
        if !self.same_stock(&hold) || hold.purpose != "checkout" {
            return Ok(Convert::Unavailable);
        }
        let payload = json!({
            "holdId": text(hold.id)?,
            "convertedAt": now,
            "purpose": "order",
            "sourceRef": self.normalized(),
            "expiresAt": null,
        });
        let kind = CONVERTED;
        Ok(Convert::Append(Decision { kind, payload }))
    }

    /// Whether `planCreateHold` finds the hold placed already. Another one of
    /// that name is `hold-id-conflict`.
    pub fn placed(&self, history: &[Fact]) -> Result<bool, Stop> {
        match hold(history)? {
            None => Ok(false),
            Some(hold) if self.reserved_by(&hold) => Ok(true),
            Some(_) => Err(Stop::Poison),
        }
    }

    /// The rest of `planCreateHold`, over what is available of the item, or
    /// `None` when the seller has no such item.
    pub fn place(&self, hold: &str, available: Option<i64>) -> Result<Place, Stop> {
        let Some(available) = available else {
            return Ok(Place::Reject(self.reject(MISSING)));
        };
        if available < self.quantity {
            return Ok(Place::Reject(self.reject(INSUFFICIENT)));
        }
        // The request's id is stream-safe text here, so only the order's can be blank.
        if js::trim(self.order).is_empty() {
            return Err(Stop::Poison);
        }
        Ok(Place::Append {
            claim: Decision {
                kind: CLAIMED,
                payload: json!({
                    "itemId": self.item,
                    "authorityRef": hold,
                    "operation": "hold-placement",
                    "quantity": self.quantity,
                }),
            },
            placed: Decision {
                kind: PLACED,
                payload: json!({
                    "holdId": hold,
                    "accountId": self.seller,
                    "itemId": js::trim(self.item),
                    "quantity": self.quantity,
                    "reason": REASON,
                    "notes": null,
                    "purpose": "order",
                    "sourceRef": self.normalized(),
                    "expiresAt": null,
                }),
            },
        })
    }

    /// `ConfirmInventoryReservation` over a stream with no events.
    pub fn confirm(&self, hold: &str) -> Decision {
        let mut payload = self.resolved();
        payload["holdId"] = js::trim(hold).into();
        let kind = CONFIRMED;
        Decision { kind, payload }
    }

    fn reject(&self, reason: &str) -> Decision {
        let mut payload = self.resolved();
        payload["reason"] = reason.into();
        let kind = REJECTED;
        Decision { kind, payload }
    }

    /// `normalizeReservationInput`.
    fn resolved(&self) -> Value {
        json!({
            "reservationRequestId": js::trim(self.id),
            "orderId": js::trim(self.order),
            "sellerAccountId": self.seller,
            "inventoryItemId": js::trim(self.item),
            "quantity": self.quantity,
        })
    }

    /// What both of its receipts return.
    pub fn result(&self, target: &str, status: &str) -> Value {
        json!({ "reservationRequestId": self.id, "holdId": target, "status": status })
    }
}

/// A hold's state as `evolveInventoryHold` leaves it.
struct Hold<'a> {
    id: &'a Value,
    account: &'a Value,
    item: &'a Value,
    quantity: &'a Value,
    purpose: &'a Value,
    source: &'a Value,
    /// None: the payload has no such member, which is not null.
    expires: Option<&'a Value>,
    /// The type of the event that last ended it.
    ended: Option<&'a str>,
}

fn hold(history: &[Fact]) -> Result<Option<Hold<'_>>, Stop> {
    let mut state = None;
    for event in history {
        let data = &event.payload;
        let hold = state.as_mut();
        match event.kind.as_str() {
            PLACED => {
                state = (data.get("holdId") != Some(&Value::Null)).then(|| Hold {
                    id: &data["holdId"],
                    account: &data["accountId"],
                    item: &data["itemId"],
                    quantity: &data["quantity"],
                    purpose: &data["purpose"],
                    source: &data["sourceRef"],
                    expires: data.get("expiresAt"),
                    ended: None,
                });
            }
            CONVERTED => {
                if let Some(hold) = hold {
                    hold.purpose = &data["purpose"];
                    hold.source = &data["sourceRef"];
                    hold.expires = data.get("expiresAt");
                }
            }
            "inventory.hold.extended" => {
                if let Some(hold) = hold {
                    hold.expires = data.get("expiresAt");
                }
            }
            HOLD_RELEASED | HOLD_CONSUMED | "inventory.hold.expired" => {
                if let Some(hold) = hold {
                    hold.ended = Some(&event.kind);
                }
            }
            _ => return Err(Stop::Poison),
        }
    }
    Ok(state)
}

/// A reservation's state as `evolveInventoryReservation` leaves it, over a
/// stream that has events.
#[derive(Debug, PartialEq)]
pub struct Reservation<'a> {
    pub status: &'static str,
    /// The last event that resolved it.
    resolved: &'a Value,
}

pub fn reservation(history: &[Fact]) -> Result<Option<Reservation<'_>>, Stop> {
    let mut state = None;
    for event in history {
        let (status, resolved) = match event.kind.as_str() {
            CONFIRMED => ("confirmed", &event.payload),
            REJECTED => ("rejected", &event.payload),
            RELEASED => (
                "released",
                state.map_or(&Value::Null, |(_, resolved)| resolved),
            ),
            _ => return Err(Stop::Poison),
        };
        state = Some((status, resolved));
    }
    Ok(state.map(|(status, resolved)| Reservation { status, resolved }))
}

impl<'a> Reservation<'a> {
    /// What a cancelled order gives back of it, or `None` when it is not
    /// confirmed or does not name its seller, item and hold.
    pub fn cancelled(&self, data: &'a Value, id: &'a str) -> Result<Option<Cancelled<'a>>, Stop> {
        let resolved = self.resolved;
        if self.status != "confirmed" {
            return Ok(None);
        }
        let (Some(seller), Some(item), Some(hold)) = (
            named(&resolved["sellerAccountId"])?,
            named(&resolved["inventoryItemId"])?,
            named(&resolved["holdId"])?,
        ) else {
            return Ok(None);
        };
        Ok(Some(Cancelled {
            data,
            resolved,
            id,
            hold,
            seller,
            item,
        }))
    }
}

/// What a cancelled request's hold does with its stock.
#[derive(Debug, PartialEq)]
pub enum Kept<'a> {
    /// It still holds the item it names.
    Active(&'a Value),
    /// The stock has left.
    Consumed,
    /// It ended, or this seller never placed it. Only the reservation is left.
    Nothing,
}

/// A cancelled order's confirmed reservation.
#[derive(Debug, PartialEq)]
pub struct Cancelled<'a> {
    data: &'a Value,
    /// The reservation's confirmation.
    resolved: &'a Value,
    /// The request's id, as the cancellation names it.
    pub id: &'a str,
    pub hold: &'a str,
    pub seller: &'a str,
    item: &'a str,
}

impl Cancelled<'_> {
    pub fn reason(&self) -> &'static str {
        if self.data["reason"] == "payment-deadline" {
            "payment-deadline"
        } else {
            "order-cancelled"
        }
    }

    /// The intent both of its receipts record. The seller must be the account
    /// the receipt is for.
    pub fn intent(&self) -> Result<Value, Stop> {
        if self.seller.is_empty() || js::trim(self.seller) != self.seller {
            return Err(Stop::Poison);
        }
        Ok(receipt::releasing(self.seller, self.hold, self.reason()))
    }

    /// `getHoldState` over the hold's own stream, as the cancellation reads it.
    pub fn kept<'h>(&self, history: &'h [Fact]) -> Result<Kept<'h>, Stop> {
        let hold = hold(history)?.filter(|hold| *hold.account == self.seller);
        Ok(match hold {
            Some(hold) if hold.ended.is_none() => Kept::Active(hold.item),
            Some(hold) if hold.ended == Some(HOLD_CONSUMED) => Kept::Consumed,
            _ => Kept::Nothing,
        })
    }

    /// When the order ended, if its payment was lost in a dispute after its seller had begun to
    /// pack it.
    pub fn packed(&self) -> Result<Option<String>, Stop> {
        let is_packed = self.data["reason"] == "payment-dispute-lost"
            && named(&self.data["packingStartedAt"])?.is_some();
        is_packed
            .then(|| dispatch::instant(self.data.get("cancelledAt")))
            .transpose()
    }

    /// `ReleaseInventoryReservation`.
    pub fn release(&self) -> Result<Decision, Stop> {
        let payload = json!({
            "reservationRequestId": self.resolved["reservationRequestId"],
            "orderId": self.resolved["orderId"],
            "holdId": self.hold,
            "sellerAccountId": self.seller,
            "releasedAt": js::trim(text(&self.data["cancelledAt"])?),
            "releaseReason": self.reason(),
        });
        let kind = RELEASED;
        Ok(Decision { kind, payload })
    }

    /// `ReleaseInventoryHold` of an active hold, whose history has been checked.
    /// Its rule for a cancelled checkout is not asked: that is never the reason.
    pub fn release_hold(&self, now: &str) -> Decision {
        Decision {
            kind: HOLD_RELEASED,
            payload: json!({
                "holdId": self.hold,
                "releasedAt": now,
                "releaseReason": self.reason(),
            }),
        }
    }

    /// `restockDecisionId`.
    pub fn decision(&self) -> Result<String, Stop> {
        let order = text(&self.data["orderId"])?;
        let digest = receipt::hex(&format!("{order}:{}", self.item));
        Ok(format!("rstk_{}", &digest[..24]))
    }

    /// `MarkRestockDecisionPending` for stock that had already left. `None`
    /// when the same stock already has a decision.
    pub fn mark(&self, history: &[Fact]) -> Result<Option<Decision>, Stop> {
        let order = js::trim(text(&self.data["orderId"])?);
        let quantity = self.resolved["quantity"].as_f64().ok_or(Stop::Poison)?;
        if quantity.fract() != 0.0 || quantity <= 0.0 {
            return Err(Stop::Poison);
        }
        let payload = json!({
            "decisionId": self.decision()?,
            "accountId": self.seller,
            "orderId": order,
            "itemId": js::trim(self.item),
            "quantity": quantity,
            "source": "order-cancelled-after-dispatch",
            "sourceRef": { "orderId": order, "reservationRequestId": js::trim(self.id) },
            "shipmentId": null,
            "returnReason": optional(&self.data["reason"])?,
            "pendingAt": js::trim(text(&self.data["cancelledAt"])?),
        });
        let mut marked = None;
        for event in history {
            match event.kind.as_str() {
                PENDING => marked = Some(&event.payload),
                RECORDED => {
                    marked.get_or_insert(&Value::Null);
                }
                _ => return Err(Stop::Poison),
            }
        }
        let Some(marked) = marked else {
            let kind = PENDING;
            return Ok(Some(Decision { kind, payload }));
        };
        let same = ["accountId", "orderId", "itemId"]
            .iter()
            .all(|name| marked[*name] == payload[*name])
            && marked["quantity"].as_f64() == Some(quantity);
        if same { Ok(None) } else { Err(Stop::Poison) }
    }
}
