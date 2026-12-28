//! Orders eBay lists as not fully shipped, and where each stands for its seller
//! (`domain/shipping.ts`).
use crate::{
    money,
    orders::{self, Fields, Line, Order, Page, State, Trouble, dollars, record, truthy},
};
use serde_json::Value;

/// `ChannelOrderFulfillmentStatus`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Active,
    Cancelled,
    Refunded,
}

impl Status {
    pub fn named(text: &str) -> Option<Self> {
        Some(match text {
            "active" => Self::Active,
            "cancelled" => Self::Cancelled,
            "refunded" => Self::Refunded,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Active => "active",
            Self::Cancelled => "cancelled",
            Self::Refunded => "refunded",
        }
    }
}

/// `EbayOrderReadiness`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Readiness {
    /// Pick and pack it.
    Ready,
    /// Nothing to do yet.
    Waiting,
    /// Answer the buyer on eBay.
    CancelRequested,
    /// Its sale still needs the seller.
    CheckSale,
    /// Chase Sets cannot prepare all of it, so it is finished on eBay.
    OnEbay,
    /// Shipped, cancelled or refunded.
    Closed,
}

impl Readiness {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Waiting => "waiting",
            Self::CancelRequested => "cancel-requested",
            Self::CheckSale => "check-sale",
            Self::OnEbay => "on-ebay",
            Self::Closed => "closed",
        }
    }
}

/// An open order without anything about the buyer (`EbayOpenOrder`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Open {
    pub order: String,
    pub ordered_at: i64,
    pub status: Status,
    /// What eBay alone says about it.
    pub standing: Readiness,
    pub shipping: &'static str,
    /// `channel` when the postage the buyer was promised is only sold by eBay.
    pub label: &'static str,
    pub lines: Vec<Line>,
    pub shipping_amount: String,
}

/// `parseEbayOpenOrders`
pub fn parse(value: &Value) -> Result<Page<Open>, Trouble> {
    orders::parse(value, open)
}

/// The members of a part eBay may leave out.
fn part<'a>(fields: Option<&'a Fields>, name: &str) -> Result<Option<&'a Fields>, Trouble> {
    match fields.and_then(|fields| fields.get(name)) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => record(value).map(Some),
    }
}

fn text<'a>(fields: Option<&'a Fields>, name: &str) -> Option<&'a str> {
    fields?.get(name)?.as_str()
}

fn usd(fields: Option<&Fields>, name: &str) -> Result<i64, Trouble> {
    let amount = part(fields, name)?.and_then(dollars);
    let cents = amount.and_then(|amount| money::cents(amount.strip_prefix('-').unwrap_or(amount)));
    Ok(cents.unwrap_or(0))
}

fn open(order: Order) -> Result<Open, Trouble> {
    let fields = Some(order.fields);
    let instructions = order.fields.get("fulfillmentStartInstructions");
    let instructions = instructions.and_then(Value::as_array);
    let instruction = match instructions.and_then(|all| all.first()) {
        None | Some(Value::Null) => None,
        Some(first) => Some(record(first)?),
    };
    let step = part(instruction, "shippingStep")?;
    let service = text(step, "shippingServiceCode")
        .unwrap_or("")
        .to_ascii_lowercase();
    // eBay's own programs send the package through eBay first and need the label eBay
    // makes for it.
    let supported = instruction.and_then(|fields| fields.get("ebaySupportedFulfillment"));
    let program = supported == Some(&Value::Bool(true))
        || part(fields, "program")?
            .is_some_and(|program| program.values().any(|value| truthy(Some(value))));
    let address = part(part(step, "shipTo")?, "contactAddress")?;
    let abroad = text(address, "countryCode") != Some("US");
    let price = part(fields, "pricingSummary")?;
    let shipping = usd(price, "deliveryCost")? - usd(price, "deliveryDiscount")?;

    let cancel = text(part(fields, "cancelStatus")?, "cancelState");
    let payment = text(fields, "orderPaymentStatus");
    let status = match (cancel, payment) {
        (Some("CANCELED"), _) => Status::Cancelled,
        (_, Some("FULLY_REFUNDED")) => Status::Refunded,
        _ => Status::Active,
    };
    // Pickup, digital delivery, several destinations, or a shipment the seller already
    // began there.
    let shippable = text(fields, "orderFulfillmentStatus") == Some("NOT_STARTED")
        && instructions.is_some_and(|all| all.len() == 1)
        && text(instruction, "fulfillmentInstructionsType") == Some("SHIP_TO");
    let standing = match (cancel, payment) {
        (Some("IN_PROGRESS"), _) => Readiness::CancelRequested,
        (_, Some("PAID" | "PARTIALLY_REFUNDED")) if shippable => Readiness::Ready,
        (_, Some("PAID" | "PARTIALLY_REFUNDED")) => Readiness::OnEbay,
        _ => Readiness::Waiting,
    };
    Ok(Open {
        order: order.id,
        ordered_at: order.sold_at,
        status,
        standing,
        shipping: if expedited(&service) {
            "expedited"
        } else {
            "standard"
        },
        label: if program || abroad || only_there(&service) {
            "channel"
        } else {
            "tracked"
        },
        lines: order.lines,
        shipping_amount: money::amount(shipping.max(0)),
    })
}

/// eBay names a shipping service by a code such as `USPSPriority` or
/// `US_eBayStandardEnvelope`, here in lower case.
fn expedited(service: &str) -> bool {
    let quick = [
        "priority",
        "express",
        "expedited",
        "2day",
        "2ndday",
        "3day",
        "3rdday",
    ];
    quick.iter().any(|quick| service.contains(quick))
}

fn only_there(service: &str) -> bool {
    let theirs = [
        "standardenvelope",
        "overnight",
        "nextday",
        "expressmail",
        "mailexpress",
    ];
    theirs.iter().any(|theirs| service.contains(theirs))
}

/// What is known here of one line of an order: the sale that was recorded, or tried
/// (`EbayLineSale`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Sale {
    pub item: String,
    pub state: State,
    pub detail: Option<String>,
    pub quantity: Option<i32>,
    pub cancelled: bool,
    pub checked: bool,
    /// Inventory kept the sale, so its stock and place are known.
    pub committed: bool,
}

fn line_readiness(line: &Line, sale: Option<&Sale>) -> Readiness {
    let Some(sale) = sale else {
        return Readiness::OnEbay;
    };
    if matches!(sale.state, State::Pending | State::Recording) {
        return if sale.checked {
            Readiness::OnEbay
        } else {
            Readiness::Waiting
        };
    }
    let agrees = sale.state == State::Recorded
        && !sale.cancelled
        && sale.detail.as_deref().is_none_or(str::is_empty)
        && line.refunded != Some(true)
        && sale.quantity == line.quantity;
    if agrees && sale.committed {
        Readiness::Ready
    } else if agrees || sale.checked {
        // The seller dealt with this line themselves, so there is nothing to pick for it.
        Readiness::OnEbay
    } else {
        Readiness::CheckSale
    }
}

/// `ebayOrderReadiness`
pub fn readiness(order: &Open, sales: &[Sale]) -> Readiness {
    if order.status != Status::Active {
        return Readiness::Closed;
    }
    if order.standing != Readiness::Ready {
        return order.standing;
    }
    let found: Vec<_> = order
        .lines
        .iter()
        .map(|line| line_readiness(line, sales.iter().find(|sale| sale.item == line.item)))
        .collect();
    [Readiness::OnEbay, Readiness::CheckSale, Readiness::Waiting]
        .into_iter()
        .find(|state| found.contains(state))
        .unwrap_or(Readiness::Ready)
}
