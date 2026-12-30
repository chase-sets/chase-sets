//! The leased passes of the two Ordering reactions that move an order along:
//! what Inventory decided about its reservations, and what became of its
//! payment. With their replay-only recovery and the operator's blocked-stream
//! retry. No bootstrap, readiness or serving change. Each command reads the
//! order's whole stream, folds it and decides as `decideOrderingOrder` does.
//! See the README for what it does not cover.
use chase_sets_ordering_support_cancellation_runner::{
    CANCELLED,
    order::{self, Order, put, same},
};
use chase_sets_projection_runner::{
    Cascades, Fact, Replay, js,
    time::{self, Parsed},
};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const CONFIRMED: &str = "inventory.reservation.confirmed";
pub const REJECTED: &str = "inventory.reservation.rejected";
pub const RELEASED: &str = "inventory.reservation.released";
pub const STARTED: &str = "payments.payment-created";
pub const CAPTURED: &str = "payments.payment-captured";
pub const FAILED: &str = "payments.payment-failed";
pub const PAYMENT_CANCELLED: &str = "payments.payment-cancelled";
/// Each reaction's types, in the manifest's order.
pub const RESERVATION_TYPES: [&str; 3] = [CONFIRMED, REJECTED, RELEASED];
pub const PAYMENT_TYPES: [&str; 4] = [STARTED, CAPTURED, FAILED, PAYMENT_CANCELLED];
/// The payment reaction's `ownedTables`. The other one writes no table.
pub const PAYMENT_TABLES: &[&str] = &[
    "ordering_payment_capture_inputs",
    "ordering_payment_deadline_inputs",
];

pub const RESERVATION_REPLAY: Replay = Replay {
    subscription: "ordering.inventory-reservation-outcomes",
    projection: "ordering-inventory-reservation-outcomes",
    source: "inventory",
    target: "ordering",
    version: 1,
    revision: 1,
    checkpoint: "ordering-inventory-reservation-outcomes:inventory:v1",
    lease: "projection-group:ordering.ordering-inventory-reservation-outcomes",
    event_types: &RESERVATION_TYPES,
    // A reaction applies one event to a transaction.
    checkpoint_stride: NonZeroUsize::new(1).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "ordering reservation outcome rejected",
    interrupted: "ordering reservation outcome transaction interrupted",
};
pub const PAYMENT_REPLAY: Replay = Replay {
    subscription: "ordering.payment-capture",
    projection: "ordering-payment-capture",
    source: "payments",
    checkpoint: "ordering-payment-capture:payments:v1",
    lease: "projection-group:ordering.ordering-payment-capture",
    event_types: &PAYMENT_TYPES,
    rejected: "ordering payment capture rejected",
    interrupted: "ordering payment capture transaction interrupted",
    ..RESERVATION_REPLAY
};

/// The reaction a pass or command is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Reservation,
    Payment,
}

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// A value this port does not evaluate: a list or object where text is
    /// stored, order ids that are not a list of texts, or a time outside the
    /// ISO forms. The group stalls rather than guess.
    Shape,
}

/// An event a command decides.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub kind: &'static str,
    pub payload: Value,
}

const REQUEST: &str = "reservationRequestId";
const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;
/// `orderPaymentDeadlines`: each token names its duration.
const CARD: (&str, i64) = ("ordering-payment-deadline-card-v1", 60 * MINUTE);
const BANK_ACCOUNT: (&str, i64) = ("ordering-payment-deadline-bank-account-v1", 5 * DAY);
const PLATFORM_CREDIT: (&str, i64) = ("ordering-payment-deadline-platform-credit-v1", 15 * MINUTE);
const STARTED_PAYMENT: (&str, i64) = ("ordering-payment-deadline-started-payment-v1", 10 * MINUTE);
const TERMINAL_FAILURE_GRACE: (&str, i64) = (
    "ordering-payment-deadline-terminal-failure-grace-v1",
    5 * MINUTE,
);

/// `LONGEST_WAIT_FOR_PAYMENT_MS`: no payment started later adds time.
const LONGEST_WAIT: i64 = 6 * DAY;

/// A time and the policy that set it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Deadline {
    pub at: String,
    pub policy: &'static str,
}

fn instant(text: &str) -> Result<i64, Stop> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms),
        Parsed::NaN => Err(Stop::Poison),
        Parsed::Unknown => Err(Stop::Shape),
    }
}

fn deadline(from: &str, (policy, duration): (&'static str, i64)) -> Result<Deadline, Stop> {
    time::iso(instant(from)? + duration)
        .map(|at| Deadline { at, policy })
        .ok_or(Stop::Shape)
}

/// `resolveOrderPaymentDeadline`.
pub fn payment_deadline(pending: &str, category: Option<&str>) -> Result<Deadline, Stop> {
    let policy = match category {
        Some("bank-account") => BANK_ACCOUNT,
        Some("platform-credit") => PLATFORM_CREDIT,
        _ => CARD,
    };
    deadline(pending, policy)
}

/// `resolveStartedPaymentDeadline`: the order's own deadline, or ten minutes
/// from the payment's start when that is later, and at most six days from when
/// the order began to wait. A missing time is no number.
pub fn started_deadline(
    pending: &str,
    started: Option<&str>,
    category: Option<&str>,
) -> Result<Deadline, Stop> {
    let own = payment_deadline(pending, category)?;
    let (policy, duration) = STARTED_PAYMENT;
    let finish = instant(started.ok_or(Stop::Poison)?)? + duration;
    let finish = finish.min(instant(pending)? + LONGEST_WAIT);
    if finish <= instant(&own.at)? {
        return Ok(own);
    }
    let at = time::iso(finish).ok_or(Stop::Shape)?;
    Ok(Deadline { at, policy })
}

/// `resolveTerminalPaymentFailureDeadline`. A missing time is no number.
pub fn grace(failed: Option<&str>) -> Result<Deadline, Stop> {
    deadline(failed.ok_or(Stop::Poison)?, TERMINAL_FAILURE_GRACE)
}

/// `normalizeRequiredText`: a value that is not text has no `trim`.
fn required(value: Option<&Value>) -> Result<&str, Stop> {
    match value.and_then(Value::as_str).map(js::trim) {
        None | Some("") => Err(Stop::Poison),
        Some(text) => Ok(text),
    }
}

/// Whether a member is this text.
fn is(fields: &Map<String, Value>, key: &str, text: &str) -> bool {
    fields.get(key).and_then(Value::as_str) == Some(text)
}

/// The order a command decides on. A stream that creates none throws.
fn load(history: &[Fact]) -> Result<Order, Stop> {
    Order::fold(history)
        .filter(|order| order.known)
        .ok_or(Stop::Poison)
}

fn object(members: &[(&str, Option<&Value>)]) -> Value {
    let mut fields = Map::new();
    for (key, value) in members {
        put(&mut fields, key, *value);
    }
    Value::Object(fields)
}

/// What Inventory decided about one of an order's reservation requests.
#[derive(Debug)]
pub struct Outcome<'a> {
    /// The order's stream.
    pub stream: String,
    kind: &'a str,
    data: &'a Map<String, Value>,
    /// `event.timing.recordedAt`
    recorded: &'a str,
}

/// The command a reservation fact dispatches, `None` for another type.
pub fn outcome(row: &Fact) -> Result<Option<Outcome<'_>>, Stop> {
    if !RESERVATION_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    Ok(Some(Outcome {
        stream: order::stream(data).ok_or(Stop::Shape)?,
        kind: &row.kind,
        data,
        recorded: &row.recorded_at,
    }))
}

impl Outcome<'_> {
    /// What the command decides over the order's complete history.
    pub fn decide(&self, history: &[Fact]) -> Result<Vec<Decision>, Stop> {
        let order = load(history)?;
        match self.kind {
            CONFIRMED => self.confirm(&order),
            REJECTED => self.reject(&order),
            _ => self.release(&order),
        }
    }

    /// `RecordReservationConfirmed`.
    fn confirm(&self, order: &Order) -> Result<Vec<Decision>, Stop> {
        if order.status == Some("cancelled") {
            return Ok(vec![]);
        }
        let hold = required(self.data.get("holdId"))?;
        let id = required(self.data.get(REQUEST))?;
        let (named, others): (Vec<_>, Vec<_>) =
            order.requests.iter().partition(|r| is(r, REQUEST, id));
        // A confirmation told again records nothing.
        if named.iter().any(|r| {
            is(r, "holdId", hold) && (is(r, "status", "confirmed") || is(r, "status", "released"))
        }) {
            return Ok(vec![]);
        }
        if !named.iter().all(|r| is(r, "status", "pending")) {
            return Err(Stop::Poison);
        }
        let request = named.first().ok_or(Stop::Poison)?;
        let at = Value::from(self.recorded);
        let mut decided = vec![Decision {
            kind: "ordering.order.reservation-confirmed",
            payload: object(&[
                ("orderId", order.id.as_ref()),
                (REQUEST, Some(&id.into())),
                ("inventoryItemId", request.get("inventoryItemId")),
                ("sellerAccountId", request.get("sellerAccountId")),
                ("quantity", request.get("quantity")),
                ("holdId", Some(&hold.into())),
                ("confirmedAt", Some(&at)),
            ]),
        }];
        if !others.iter().any(|r| is(r, "status", "pending")) {
            let deadline = payment_deadline(self.recorded, None)?;
            decided.push(Decision {
                kind: "ordering.order.pending-payment-recorded",
                payload: object(&[
                    ("orderId", order.id.as_ref()),
                    ("pendingPaymentAt", Some(&at)),
                    ("paymentDeadlineAt", Some(&deadline.at.into())),
                    ("paymentDeadlinePolicy", Some(&deadline.policy.into())),
                ]),
            });
        }
        Ok(decided)
    }

    /// `RecordReservationRejected`, which cancels the order.
    fn reject(&self, order: &Order) -> Result<Vec<Decision>, Stop> {
        if order.status == Some("cancelled") {
            return Ok(vec![]);
        }
        let id = self.data.get(REQUEST);
        let mut requests = order.requests.clone();
        let mut matched = false;
        for request in requests.iter_mut().filter(|r| same(r.get(REQUEST), id)) {
            matched = true;
            let reason = required(self.data.get("reason"))?;
            if is(request, "status", "rejected") && is(request, "rejectionReason", reason) {
                continue;
            }
            if !is(request, "status", "pending") {
                return Err(Stop::Poison);
            }
            put(request, "status", Some(&"rejected".into()));
            put(request, "rejectionReason", Some(&reason.into()));
        }
        if !matched {
            return Ok(vec![]);
        }
        let reason = required(self.data.get("reason"))?;
        Ok(vec![
            Decision {
                kind: "ordering.order.reservation-rejected",
                payload: object(&[
                    ("orderId", order.id.as_ref()),
                    (REQUEST, Some(&required(id)?.into())),
                    ("rejectedAt", Some(&self.recorded.into())),
                    ("reason", Some(&reason.into())),
                ]),
            },
            Decision {
                kind: CANCELLED,
                payload: order
                    .cancelled(self.recorded, "inventory-unavailable", &requests)
                    .ok_or(Stop::Poison)?,
            },
        ])
    }

    /// `RecordReservationReleased`, which a cancelled order takes too.
    fn release(&self, order: &Order) -> Result<Vec<Decision>, Stop> {
        let hold = required(self.data.get("holdId"))?;
        let id = self.data.get(REQUEST);
        let named = || order.requests.iter().filter(|r| same(r.get(REQUEST), id));
        // A release told again records nothing.
        if named().any(|r| is(r, "holdId", hold) && is(r, "status", "released")) {
            return Ok(vec![]);
        }
        // Nor does one for a hold the order was cancelled without recording.
        if order.status == Some("cancelled") && named().any(|r| is(r, "status", "pending")) {
            return Ok(vec![]);
        }
        if !named().all(|r| is(r, "status", "confirmed") && is(r, "holdId", hold)) {
            return Err(Stop::Poison);
        }
        if named().next().is_none() {
            return Ok(vec![]);
        }
        let released = required(self.data.get("releasedAt"))?;
        Ok(vec![Decision {
            kind: "ordering.order.reservation-released",
            payload: object(&[
                ("orderId", order.id.as_ref()),
                (REQUEST, Some(&required(id)?.into())),
                ("holdId", Some(&hold.into())),
                ("releasedAt", Some(&released.into())),
            ]),
        }])
    }
}

/// `MarkReadyForFulfillment` over an order's complete history.
pub fn ready(history: &[Fact], captured: Option<&Value>) -> Result<Vec<Decision>, Stop> {
    let order = load(history)?;
    match order.status {
        Some("ready-for-fulfillment" | "cancelled") => Ok(vec![]),
        Some("pending-payment") => Ok(vec![Decision {
            kind: "ordering.order.ready-for-fulfillment-recorded",
            payload: object(&[
                ("orderId", order.id.as_ref()),
                ("readyForFulfillmentAt", Some(&required(captured)?.into())),
            ]),
        }]),
        _ => Err(Stop::Poison),
    }
}

/// Since when an order awaits its payment, from its complete history. `None` is
/// an order that never did, or that is not there.
pub fn awaiting(history: &[Fact]) -> Result<Option<String>, Stop> {
    match Order::fold(history).ok_or(Stop::Poison)?.pending {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(since)) => Ok(Some(since).filter(|since| !since.is_empty())),
        Some(_) => Err(Stop::Shape),
    }
}

/// What the payment reaction does with a stored fact.
#[derive(Debug, PartialEq)]
pub enum Payment<'a> {
    /// `recordPaymentDeadlineStarted` for the orders that await payment.
    Started {
        orders: Vec<&'a str>,
        payment: Option<String>,
        category: Option<String>,
        at: Option<String>,
    },
    /// The capture's row, then each order that is not cancelled in turn.
    Captured {
        orders: Vec<&'a str>,
        /// `$1`, `$2` and `$4` to `$9`.
        binds: [Option<String>; 8],
        at: Option<&'a Value>,
    },
    /// `recordTerminalPaymentFailureDeadline`.
    Ended {
        /// `None`: the orders whose deadline the payment set.
        orders: Option<Vec<&'a str>>,
        payment: Option<String>,
        at: Option<String>,
        code: Option<String>,
    },
}

/// The incumbent handler's plan, `None` for another type or a payment that
/// names no order to give a deadline.
pub fn payment(row: &Fact) -> Result<Option<Payment<'_>>, Stop> {
    if !PAYMENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let member = |key: &str| bind(data.get(key));
    Ok(Some(match row.kind.as_str() {
        STARTED => {
            let orders = order_ids(data)?;
            if orders.is_empty() {
                return Ok(None);
            }
            Payment::Started {
                orders,
                payment: member("paymentId")?,
                category: member("paymentMethodCategory")?,
                at: member("createdAt")?,
            }
        }
        CAPTURED => Payment::Captured {
            orders: order_ids(data)?,
            binds: [
                member("paymentId")?,
                member("buyerAccountId")?,
                member("amount")?,
                member("currencyCode")?,
                member("processorName")?,
                member("processorPaymentReference")?,
                member("processorStatus")?,
                member("capturedAt")?,
            ],
            at: data.get("capturedAt"),
        },
        FAILED => {
            let orders = order_ids(data)?;
            if orders.is_empty() {
                return Ok(None);
            }
            Payment::Ended {
                orders: Some(orders),
                payment: member("paymentId")?,
                at: member("failedAt")?,
                code: member("failureCode")?,
            }
        }
        _ => Payment::Ended {
            orders: None,
            payment: member("paymentId")?,
            at: member("cancelledAt")?,
            code: Some("payment-cancelled".to_owned()),
        },
    }))
}

/// `data.orderIds ?? []`.
fn order_ids(data: &Map<String, Value>) -> Result<Vec<&str>, Stop> {
    match data.get("orderIds") {
        None | Some(Value::Null) => Ok(vec![]),
        Some(Value::Array(ids)) => ids
            .iter()
            .map(|id| id.as_str().ok_or(Stop::Shape))
            .collect(),
        Some(_) => Err(Stop::Shape),
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
fn bind(value: Option<&Value>) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(text)) => Ok(Some(text.clone())),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Shape),
        Some(scalar) => Ok(Some(js::stringify(scalar))),
    }
}
