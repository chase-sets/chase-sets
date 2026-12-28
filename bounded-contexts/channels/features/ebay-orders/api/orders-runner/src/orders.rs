//! What eBay says of a seller's orders, and what a read of them changes here
//! (`domain/orders.ts`). Every time is in milliseconds.
use crate::{money, refunds};
use chase_sets_channels_ebay::{Environment, PROVIDER};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

const MINUTE: i64 = 60_000;
const DAY: i64 = 24 * 60 * MINUTE;
/// How long after a read of new orders the next is due.
pub const POLL: i64 = 5 * MINUTE;
/// Each read repeats the last day, so an order eBay listed late is still seen.
pub const OVERLAP: i64 = DAY;
/// The longest stretch one read covers.
pub const WINDOW: i64 = 2 * DAY;
/// How often the last month is read again, to notice cancellations.
pub const RECHECK: i64 = DAY;
/// How far back that goes.
pub const RECHECK_BACK: i64 = 30 * DAY;
/// It also finds orders sold up to this long ago that eBay changed since, such as by a
/// late refund.
pub const CHANGED_BACK: i64 = 90 * DAY;
/// The orders asked for at once.
pub const PAGE: usize = 200;
/// The most answers one list may take.
pub const PAGES: usize = 50;
/// The most bytes one of them may take.
pub const PAGE_BYTES: usize = 8 * 1024 * 1024;

pub const SKU_MISSING: &str = "sku-missing";
pub const AMOUNT_UNREADABLE: &str = "amount-unreadable";
pub const INVENTORY_REFUSED: &str = "inventory-refused";
/// The quantity, or a refund the seller already acted on, is no longer what it was.
pub const QUANTITY_CHANGED: &str = "quantity-changed";
pub const REFUNDED: &str = "refunded";

const LINE: &str = "ebay-order-line/v1";

pub type Fields = Map<String, Value>;

/// Why a read came to nothing (`EbayOrderReadProblem`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trouble {
    /// The seller has to let Chase Sets in again.
    Denied,
    Unavailable,
    Unreadable,
    TooMany,
}

impl Trouble {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Denied => "access-denied",
            Self::Unavailable => "unavailable",
            Self::Unreadable => "unreadable",
            Self::TooMany => "too-many-orders",
        }
    }
}

/// One line of an order, without anything about the buyer (`EbayOrderLine`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub order: String,
    pub item: String,
    pub listing: String,
    /// The hashed SKU that names a managed offer. None when eBay names no SKU.
    pub variation: Option<String>,
    pub quantity: Option<i32>,
    /// What the buyer paid for one unit. None when it cannot be read as US dollars.
    pub unit_price: Option<String>,
    pub sold_at: i64,
    pub cancelled: bool,
    /// The buyer got back what this line cost, so its stock may be with the seller again.
    /// None when eBay does not say.
    pub refunded: Option<bool>,
}

/// One order as eBay sent it, with what every reader of it needs.
pub struct Order<'a> {
    pub fields: &'a Fields,
    pub id: String,
    pub sold_at: i64,
    pub lines: Vec<Line>,
}

/// One answer of eBay's (`EbayOrders`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Page<T> {
    /// How many orders the whole list has.
    pub total: usize,
    pub ids: Vec<String>,
    pub orders: Vec<T>,
}

pub fn record(value: &Value) -> Result<&Fields, Trouble> {
    value.as_object().ok_or(Trouble::Unreadable)
}

/// JavaScript's `Boolean`.
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64() != Some(0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// A whole number from `least` to `most`, however it is written.
fn whole(value: Option<&Value>, least: f64, most: f64) -> Option<f64> {
    let value = value?.as_f64()?;
    (value.fract() == 0.0 && (least..=most).contains(&value)).then_some(value)
}

fn identifier(value: Option<&Value>) -> Result<String, Trouble> {
    value
        .and_then(Value::as_str)
        .filter(|text| {
            (1..=128).contains(&text.len())
                && text.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        })
        .map(str::to_owned)
        .ok_or(Trouble::Unreadable)
}

fn list(value: Option<&Value>) -> Result<&[Value], Trouble> {
    match value {
        Some(Value::Array(items)) => Ok(items),
        _ => Err(Trouble::Unreadable),
    }
}

/// eBay states a line's price for all its units, and the discounted price only when there
/// is one.
fn unit_price(line: &Fields, quantity: Option<i32>) -> Option<String> {
    let cost = line
        .get("discountedLineItemCost")
        .filter(|cost| !cost.is_null())
        .or_else(|| line.get("lineItemCost"))?;
    let units = i64::from(quantity?);
    let total = dollars(cost.as_object()?).and_then(money::cents)?;
    Some(money::amount((total * 2 + units) / (units * 2)))
}

/// The text of one of eBay's amounts, if it is in US dollars.
pub fn dollars(amount: &Fields) -> Option<&str> {
    let text = |name: &str| amount.get(name).and_then(Value::as_str);
    text("value").filter(|_| text("currency") == Some("USD"))
}

/// Reads one answer (`parseEbayOrders`). What names an order or says when it was must be
/// readable, or the whole read fails and is made again: a skipped order would leave stock
/// too high without anyone knowing. An unreadable count or price stays on its line.
pub fn parse<T>(
    value: &Value,
    read: impl Fn(Order) -> Result<T, Trouble>,
) -> Result<Page<T>, Trouble> {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    let page = record(value)?;
    let total = whole(page.get("total"), 0.0, SAFE).ok_or(Trouble::Unreadable)? as usize;
    // eBay leaves an empty list out of its answer instead of sending [].
    let found = match page.get("orders") {
        None if total == 0 => &[],
        orders => list(orders)?,
    };
    let mut ids = Vec::with_capacity(found.len());
    let mut orders = Vec::with_capacity(found.len());
    for order in found {
        let fields = record(order)?;
        let id = identifier(fields.get("orderId"))?;
        let created = fields.get("creationDate").and_then(Value::as_str);
        let Some(Parsed::Ms(sold_at)) = created.map(time::parse) else {
            return Err(Trouble::Unreadable);
        };
        // Any other state counts the sale: too little stock is safer than selling
        // something twice.
        let cancelled = match fields.get("cancelStatus") {
            status if !truthy(status) => false,
            Some(status) => record(status)?.get("cancelState") == Some(&json!("CANCELED")),
            None => false,
        };
        let lines = list(fields.get("lineItems"))?
            .iter()
            .map(|line| {
                let line = record(line)?;
                let quantity = whole(line.get("quantity"), 1.0, f64::from(i32::MAX));
                let quantity = quantity.map(|quantity| quantity as i32);
                let sku = line.get("sku").and_then(Value::as_str);
                Ok(Line {
                    order: id.clone(),
                    item: identifier(line.get("lineItemId"))?,
                    listing: identifier(line.get("legacyItemId"))?,
                    variation: sku.filter(|sku| !sku.is_empty()).map(sha256),
                    quantity,
                    unit_price: unit_price(line, quantity),
                    sold_at,
                    cancelled,
                    refunded: refunds::line_refunded(fields, line),
                })
            })
            .collect::<Result<_, _>>()?;
        ids.push(id.clone());
        orders.push(read(Order {
            fields,
            id,
            sold_at,
            lines,
        })?);
    }
    Ok(Page { total, ids, orders })
}

pub fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// An eBay listing whose stock the seller manages here (`EbaySaleLink`), with the times
/// that say which sales the confirmed stock count already has. The check that confirmed it
/// began at `counted_from` and had read eBay's quantities by `sales_from`. A sale in
/// between may or may not be in that count.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    pub listing: String,
    pub variation: String,
    pub counted_from: i64,
    pub sales_from: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Pending,
    Recording,
    Recorded,
    Unmapped,
    Refused,
    InCheck,
}

impl State {
    pub fn named(text: &str) -> Option<Self> {
        Some(match text {
            "pending" => Self::Pending,
            "recording" => Self::Recording,
            "recorded" => Self::Recorded,
            "unmapped" => Self::Unmapped,
            "refused" => Self::Refused,
            "in-check" => Self::InCheck,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Recording => "recording",
            Self::Recorded => "recorded",
            Self::Unmapped => "unmapped",
            Self::Refused => "refused",
            Self::InCheck => "in-check",
        }
    }
}

/// What is kept of a line (`StoredEbayOrderLine`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stored {
    pub state: State,
    pub detail: Option<String>,
    pub variation: Option<String>,
    pub quantity: Option<i32>,
    pub unit_price: Option<String>,
    pub cancelled: bool,
    /// The seller said they dealt with it.
    pub checked: bool,
}

/// What a read of one line changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Plan {
    Keep,
    /// Forgets a line that was cancelled before Inventory heard of its sale, or that turns
    /// out to have sold other stock.
    Drop,
    Store(Stored),
}

fn classify(
    line: &Line,
    variation: Option<&String>,
    links: &[Link],
) -> Option<(State, Option<&'static str>)> {
    let link = links.iter().find(|link| {
        link.listing == line.listing
            && variation.is_none_or(|variation| link.variation == *variation)
    })?;
    // Otherwise it is already in the count the seller confirmed.
    if line.sold_at < link.counted_from {
        return None;
    }
    Some(if variation.is_none() {
        (State::Unmapped, Some(SKU_MISSING))
    } else if line.sold_at < link.sales_from {
        (State::InCheck, None)
    } else if line.quantity.is_none() || line.unit_price.is_none() {
        (State::Refused, Some(AMOUNT_UNREADABLE))
    } else {
        (State::Pending, None)
    })
}

/// `planEbayOrderLine`. Once recording starts, the stored facts are the ones Inventory was
/// given, so a later difference asks the seller instead of rewriting them. A recorded sale
/// that is refunded in full or cancelled asks about its stock once, whichever comes first.
/// Only a refund that did not go through after all changes that: a question nobody answered
/// is taken back, and the seller is asked to check the sale again once they may have acted
/// on it, or once shipping has given the order up, even if this line never showed the
/// refund. `given_up` says that shipping was told so, which does not take it up again.
pub fn plan(line: &Line, links: &[Link], stored: Option<&Stored>, given_up: bool) -> Plan {
    let was_refunded = stored.is_some_and(|stored| stored.detail.as_deref() == Some(REFUNDED));
    if let Some(stored) = stored
        && matches!(stored.state, State::Recording | State::Recorded)
    {
        let over = stored.cancelled || was_refunded;
        let cancelled = stored.cancelled || line.cancelled;
        let changed = line.quantity.is_some() && line.quantity != stored.quantity;
        let kept = !cancelled && line.refunded == Some(false);
        let undone = over && kept;
        let detail = if undone {
            (stored.checked || given_up || changed).then_some(QUANTITY_CHANGED)
        } else if !over && line.refunded == Some(true) && !line.cancelled {
            // Noted at once, and asked as soon as Inventory has the sale.
            Some(REFUNDED)
        } else if !over && (changed || (given_up && kept)) {
            Some(QUANTITY_CHANGED)
        } else {
            stored.detail.as_deref()
        };
        if cancelled == stored.cancelled && detail == stored.detail.as_deref() {
            return Plan::Keep;
        }
        return Plan::Store(Stored {
            cancelled,
            detail: detail.map(str::to_owned),
            checked: over && !undone && stored.checked,
            ..stored.clone()
        });
    }
    let forget = match stored {
        Some(_) => Plan::Drop,
        None => Plan::Keep,
    };
    if line.cancelled {
        return forget;
    }
    // eBay may name the SKU only later, and a later answer that leaves it out changes
    // nothing.
    let known = stored.and_then(|stored| stored.variation.as_ref());
    let variation = line.variation.as_ref().or(known);
    let refund = line.refunded.unwrap_or(was_refunded).then_some(REFUNDED);
    if let Some(stored) = stored {
        if stored.checked {
            return Plan::Keep;
        }
        if stored.variation.as_ref() == variation
            && stored.quantity == line.quantity
            && stored.unit_price == line.unit_price
        {
            if stored.state != State::Pending || stored.detail.as_deref() == refund {
                return Plan::Keep;
            }
            return Plan::Store(Stored {
                detail: refund.map(str::to_owned),
                ..stored.clone()
            });
        }
    }
    // The SKU may show that the line sold stock the seller does not manage here.
    let Some((state, detail)) = classify(line, variation, links) else {
        return forget;
    };
    let detail = if state == State::Pending {
        refund
    } else {
        detail
    };
    Plan::Store(Stored {
        state,
        detail: detail.map(str::to_owned),
        variation: variation.cloned(),
        quantity: line.quantity,
        unit_price: line.unit_price.clone(),
        cancelled: false,
        checked: false,
    })
}

/// How far a seller's orders were read (`EbayOrderProgress`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    /// The earliest time any managed listing's sales count from.
    pub counted_from: i64,
    pub read_through: Option<i64>,
    /// Where the current monthly re-read goes on. None between two of them.
    pub recheck_through: Option<i64>,
    pub recheck_started: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    New,
    Recheck,
}

/// A stretch of orders to read.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub kind: Kind,
    pub from: i64,
    pub to: i64,
}

impl Progress {
    /// The next stretch, or None when nothing is due yet (`nextEbayOrderWindow`).
    pub fn window(&self, now: i64) -> Option<Window> {
        let Some(through) = self.read_through.filter(|through| now - through < POLL) else {
            let from = self.read_through.map_or(self.counted_from, |through| {
                (through - OVERLAP).max(self.counted_from)
            });
            return (from < now).then(|| Window {
                kind: Kind::New,
                from,
                to: now.min(from + WINDOW),
            });
        };
        let due = self
            .recheck_started
            .is_none_or(|started| now - started >= RECHECK);
        let from = self
            .recheck_through
            .or_else(|| due.then(|| (now - RECHECK_BACK).max(self.counted_from)))?;
        let stop = through - OVERLAP;
        (from < stop).then(|| Window {
            kind: Kind::Recheck,
            from,
            to: stop.min(from + WINDOW),
        })
    }

    /// How far it is once every order of a stretch was read (`afterEbayOrderWindow`).
    pub fn after(self, window: Window, now: i64) -> Self {
        if window.kind == Kind::New {
            return Self {
                read_through: Some(window.to),
                ..self
            };
        }
        let done = self
            .read_through
            .is_none_or(|through| window.to >= through - OVERLAP);
        Self {
            recheck_through: (!done).then_some(window.to),
            recheck_started: match self.recheck_through {
                None => Some(now),
                Some(_) => self.recheck_started,
            },
            ..self
        }
    }
}

/// How long to wait after so many failures in a row: 1, 2, 4 minutes and so on, up to an
/// hour (`ebayOrderRetryMs`).
pub fn retry(failures: i32) -> i64 {
    (1 << (failures - 1).clamp(0, 6)).min(60) * MINUTE
}

/// What Inventory knows a line's sale by (`ebayOrderSaleKey`). A seller's binding outlives
/// a reconnect, so an order read again through a new Connection is the same sale.
pub fn sale_key(environment: Environment, binding: &str, order: &str, item: &str) -> Value {
    json!({
        "version": "v1",
        "providerKey": PROVIDER,
        "sellerEnvironmentLineage":
            json!(["ebay-seller/v1", environment.as_str(), binding]).to_string(),
        "orderLineIdentity": json!([LINE, order, item]).to_string(),
    })
}

/// eBay's name for the line behind a sale, or None when it is no line of this order
/// (`ebayLineItemOf`).
pub fn line_item(order: &str, identity: &str) -> Option<String> {
    let parts: Value = serde_json::from_str(identity).ok()?;
    let part = |at: usize| parts.as_array()?.get(at)?.as_str();
    (part(0) == Some(LINE) && part(1) == Some(order))
        .then(|| part(2))
        .flatten()
        .map(str::to_owned)
}
