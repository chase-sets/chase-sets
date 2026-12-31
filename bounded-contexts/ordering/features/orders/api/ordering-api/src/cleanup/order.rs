//! An order's whole history: `foldOrderHistory`.

use super::{Asked, MOST_HOLDS, Untold, count, is_of, must, stock::Reserved, text};
use chase_sets_event_store::{Pool, Recorded, read_recorded};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// `ORDER_CLEANUP_AUTHORITY_ORDER_MAX_EVENTS`
const MOST: usize = 500;

/// What `cancellationReservationSnapshotMatches` finds of each request, and nothing else.
const SNAPSHOT: [&str; 8] = [
    "holdId",
    "inventoryItemId",
    "quantity",
    "rejectionReason",
    "releasedAt",
    "reservationRequestId",
    "sellerAccountId",
    "status",
];

/// One request for stock, as the order was made with it, and what the order was told of it.
#[derive(Debug)]
pub struct Declared {
    pub id: String,
    pub item: String,
    pub seller: String,
    pub quantity: i64,
    /// The one a checkout had made.
    hold: Option<String>,
    told: Told,
}

#[derive(Debug, PartialEq)]
enum Told {
    Nothing,
    Confirmed(String),
    Rejected(String),
}

#[derive(Debug)]
pub struct Cancelled {
    why: String,
    /// `recordedAt`
    pub at: String,
    pub status_before: &'static str,
}

#[derive(Debug)]
pub struct Order {
    pub declared: Vec<Declared>,
    is_pending_payment: bool,
    pub is_paid: bool,
    pub cancelled: Option<Cancelled>,
    pub version: i64,
}

impl Declared {
    fn read(request: &Value) -> Option<Self> {
        let own = |name: &str| text(request, name).map(str::to_owned);
        let hold = match request.get("holdId") {
            None | Some(Value::Null) => None,
            Some(_) => Some(own("holdId")?),
        };
        Some(Self {
            id: own("reservationRequestId")?,
            item: own("inventoryItemId")?,
            seller: own("sellerAccountId")?,
            quantity: count(request, "quantity")?,
            hold,
            told: Told::Nothing,
        })
    }

    /// Whether a cancellation says of this request what the order says.
    fn is_as(&self, snapshot: &Value) -> bool {
        let Some(members) = snapshot.as_object() else {
            return false;
        };
        let (status, hold, rejected) = match &self.told {
            Told::Nothing => ("pending", self.hold.as_deref(), None),
            Told::Confirmed(hold) => ("confirmed", Some(hold.as_str()), None),
            Told::Rejected(why) => ("rejected", self.hold.as_deref(), Some(why.as_str())),
        };
        let has_all = members.len() == SNAPSHOT.len()
            && SNAPSHOT.iter().all(|name| members.contains_key(*name));
        let said = |name: &str| snapshot[name].as_str();
        let nullable = |name: &str, expected: Option<&str>| match expected {
            Some(expected) => said(name) == Some(expected),
            None => snapshot[name].is_null(),
        };
        has_all
            && said("reservationRequestId") == Some(self.id.as_str())
            && said("inventoryItemId") == Some(self.item.as_str())
            && said("sellerAccountId") == Some(self.seller.as_str())
            && count(snapshot, "quantity") == Some(self.quantity)
            && said("status") == Some(status)
            && nullable("holdId", hold)
            && nullable("rejectionReason", rejected)
            && snapshot["releasedAt"].is_null()
    }

    /// Whether Inventory answered this request as the order was told, or before it was told.
    pub fn agrees(&self, answered: Option<&Reserved>) -> bool {
        match &self.told {
            Told::Nothing => true,
            Told::Confirmed(hold) => answered.is_some_and(|answered| answered.hold == *hold),
            Told::Rejected(_) => answered.is_none(),
        }
    }
}

impl Order {
    pub fn status(&self) -> &'static str {
        if self.cancelled.is_some() {
            "cancelled"
        } else if self.is_paid {
            "ready-for-fulfillment"
        } else if self.is_pending_payment {
            "pending-payment"
        } else {
            "pending-reservation"
        }
    }

    /// `governedOrderReleaseReason`: why Inventory gives the stock back of an order that was cancelled
    /// before it was paid. None for any other order.
    pub fn releases_for(&self) -> Option<&'static str> {
        let cancelled = self.cancelled.as_ref().filter(|_| !self.is_paid)?;
        Some(if cancelled.why == "payment-deadline" {
            "payment-deadline"
        } else {
            "order-cancelled"
        })
    }

    pub fn fold(history: &[Recorded], asked: &Asked<'_>, since: &str) -> Result<Self, Untold> {
        // An order of another tenant or buyer is as one that is not there.
        if !is_of(asked.tenant, history) {
            return Err(Untold::NotFound);
        }
        let (first, rest) = history.split_first().ok_or(Untold::NotFound)?;
        let made = &first.event.payload;
        must(first.event.kind == "ordering.order.created" && first.event.version == 1)?;
        must(text(made, "orderId") == Some(asked.order))?;
        let buyer = text(made, "buyerAccountId").ok_or(Untold::Incomplete)?;
        if buyer != asked.buyer {
            return Err(Untold::NotFound);
        }
        must(text(made, "sourceType").is_some() && first.recorded_at.as_str() >= since)?;
        let mut order = Self {
            declared: declared(made)?,
            is_pending_payment: false,
            is_paid: false,
            cancelled: None,
            version: history.last().map_or(1, |last| last.event.version),
        };
        let amounts = amounts(made, "lines", "lineTotalAmount").ok_or(Untold::Incomplete)?;
        must(!amounts.is_empty())?;
        let mut held = HashSet::new();
        let mut released = HashSet::new();
        for (at, stored) in rest.iter().enumerate() {
            let data = &stored.event.payload;
            must(text(data, "orderId") == Some(asked.order))?;
            match stored.event.kind.as_str() {
                "ordering.order.line-item-amounts-published" => {
                    must(
                        at == 0
                            && self::amounts(data, "lineItems", "amount") == Some(amounts.clone()),
                    )?;
                }
                "ordering.order.reservation-confirmed" => {
                    let hold = text(data, "holdId").ok_or(Untold::Incomplete)?;
                    let request = order.untold(data)?;
                    must(text(data, "inventoryItemId") == Some(request.item.as_str()))?;
                    must(text(data, "sellerAccountId") == Some(request.seller.as_str()))?;
                    must(count(data, "quantity") == Some(request.quantity))?;
                    must(held.insert(hold))?;
                    request.told = Told::Confirmed(hold.to_owned());
                }
                "ordering.order.reservation-rejected" => {
                    let why = text(data, "reason").ok_or(Untold::Incomplete)?;
                    order.untold(data)?.told = Told::Rejected(why.to_owned());
                }
                "ordering.order.pending-payment-recorded" => {
                    must(order.status() == "pending-reservation")?;
                    must(order.declared.iter().all(|own| own.told != Told::Nothing))?;
                    order.is_pending_payment = true;
                }
                "ordering.order.ready-for-fulfillment-recorded" => {
                    must(order.status() == "pending-payment")?;
                    order.is_paid = true;
                }
                "ordering.order.cancelled" => {
                    let cancelled = order.cancellation(data, buyer).ok_or(Untold::Incomplete)?;
                    let at = stored.recorded_at.clone();
                    order.cancelled = Some(Cancelled { at, ..cancelled });
                }
                "ordering.order.reservation-released" => {
                    must(order.cancelled.is_some())?;
                    let (id, hold) = (text(data, "reservationRequestId"), text(data, "holdId"));
                    let mut requests = order.declared.iter();
                    let is_held = requests.any(|own| {
                        Some(own.id.as_str()) == id
                            && matches!(&own.told, Told::Confirmed(own) if Some(own.as_str()) == hold)
                    });
                    must(is_held && released.insert(id))?;
                }
                _ => return Err(Untold::Incomplete),
            }
        }
        // One that was cancelled after it was paid is not given back this way, and is told as paid.
        Ok(order)
    }

    /// The request an outcome is of, which has none yet.
    fn untold(&mut self, data: &Value) -> Result<&mut Declared, Untold> {
        must(self.cancelled.is_none())?;
        let id = text(data, "reservationRequestId").ok_or(Untold::Incomplete)?;
        let mut requests = self.declared.iter_mut();
        let request = requests.find(|own| own.id == id && own.told == Told::Nothing);
        request.ok_or(Untold::Incomplete)
    }

    fn cancellation(&self, data: &Value, buyer: &str) -> Option<Cancelled> {
        let status = self.status();
        let requests = data.get("reservationRequests")?.as_array()?;
        // Those written before these two fields were said go without them.
        let is_said =
            |name: &str, expected: &str| data.get(name).is_none_or(|said| said == expected);
        let is_whole = self.cancelled.is_none()
            && requests.len() == self.declared.len()
            && self
                .declared
                .iter()
                .zip(requests)
                .all(|(own, said)| own.is_as(said))
            && is_said("buyerAccountId", buyer)
            && is_said("statusBeforeCancellation", status);
        is_whole.then_some(Cancelled {
            why: text(data, "reason")?.to_owned(),
            at: String::new(),
            status_before: status,
        })
    }
}

fn declared(made: &Value) -> Result<Vec<Declared>, Untold> {
    let requests = made.get("reservationRequests").and_then(Value::as_array);
    let requests = requests.ok_or(Untold::Incomplete)?;
    must((1..=MOST_HOLDS).contains(&requests.len()))?;
    let declared: Option<Vec<_>> = requests.iter().map(Declared::read).collect();
    let declared = declared.ok_or(Untold::Incomplete)?;
    let ids: HashSet<_> = declared.iter().map(|own| &own.id).collect();
    must(ids.len() == declared.len())?;
    Ok(declared)
}

/// The amount of each line, by its id, which only one line has.
fn amounts(of: &Value, lines: &str, amount: &str) -> Option<HashMap<String, String>> {
    let mut all = HashMap::new();
    for line in of.get(lines)?.as_array()? {
        let (id, amount) = (text(line, "lineId")?, text(line, amount)?);
        if all.insert(id.to_owned(), amount.to_owned()).is_some() {
            return None;
        }
    }
    Some(all)
}

pub async fn read(ordering: &Pool, asked: &Asked<'_>, since: &str) -> Result<Order, Untold> {
    let stream = format!("ordering.order-{}", asked.order);
    let mut session = ordering.session().await.map_err(|_| Untold::Incomplete)?;
    let history = read_recorded(&mut session, &stream, MOST).await;
    Order::fold(&history.map_err(|_| Untold::Incomplete)?, asked, since)
}
