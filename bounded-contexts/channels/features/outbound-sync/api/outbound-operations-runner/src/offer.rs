//! One eBay offer as eBay tells it, and what is asked of it
//! (`ebay-publication/api/provider.ts`).
use crate::safe_integer;
use chase_sets_channels_ebay::{Answered, component, error_ids};
use chase_sets_projection_runner::js;
use serde_json::Value;

/// Where eBay's Inventory API is.
pub const INVENTORY: &str = "/sell/inventory/v1";
/// Where a price, a quantity or both are changed.
pub const CHANGE: &str = "/sell/inventory/v1/bulk_update_price_quantity";
// eBay's own numbers for "that offer is not there" and "something went wrong on our side".
const MISSING: i64 = 25713;
const SYSTEM: i64 = 25001;

/// Why a listing was not changed (`ChannelPublicationRejectionCode`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    RateLimited,
    Unavailable,
    Authorization,
    NotFound,
    Validation,
    Conflict,
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::RateLimited => "rate-limited",
            Self::Unavailable => "provider-unavailable",
            Self::Authorization => "authorization",
            Self::NotFound => "not-found",
            Self::Validation => "validation",
            Self::Conflict => "conflict",
        }
    }

    /// `refusal`. A part of an answer can lack a status, which is then not a number.
    fn of(status: f64, ids: &[i64]) -> Self {
        if status == 429.0 {
            Self::RateLimited
        } else if status == 401.0 || status == 408.0 || status >= 500.0 || ids.contains(&SYSTEM) {
            // A token can lapse between two calls; the next attempt gets the renewed one.
            Self::Unavailable
        } else if status == 403.0 {
            Self::Authorization
        } else if status == 404.0 || ids.contains(&MISSING) {
            Self::NotFound
        } else {
            Self::Validation
        }
    }
}

/// `ChannelPublicationPrice`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Price {
    pub minor: i64,
    pub currency: String,
}

/// `LiveEbayOffer`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    pub sku: Option<String>,
    pub listing: Option<String>,
    pub live: bool,
    pub on_hold: bool,
    /// A fixed-price listing on eBay's US site, the only kind Chase Sets manages.
    pub managed_kind: bool,
    pub available: Option<i64>,
    pub sold: Option<i64>,
    pub price: Option<Price>,
}

impl Offer {
    /// `readEbayOffer`'s reading of what eBay said.
    pub fn read(offer: &Value) -> Self {
        let listing = &offer["listing"];
        let status = &listing["listingStatus"];
        Self {
            sku: text(&offer["sku"]),
            listing: text(&listing["listingId"]),
            live: offer["status"] == "PUBLISHED"
                && (*status == "ACTIVE" || *status == "OUT_OF_STOCK"),
            on_hold: listing["listingOnHold"] == true,
            managed_kind: offer["marketplaceId"] == "EBAY_US" && offer["format"] == "FIXED_PRICE",
            available: count(&offer["availableQuantity"]),
            sold: count(&listing["soldQuantity"]),
            price: usd(&offer["pricingSummary"]["price"]),
        }
    }
}

/// A text that says something.
pub fn text(value: &Value) -> Option<String> {
    let text = value.as_str().filter(|text| !text.is_empty());
    text.map(str::to_owned)
}

fn count(value: &Value) -> Option<i64> {
    safe_integer(value).filter(|count| *count >= 0)
}

/// `usdCents`: `/^(\d{1,12})(?:\.(\d{1,2}))?$/` in US dollars.
fn usd(price: &Value) -> Option<Price> {
    let amount = price["value"]
        .as_str()
        .filter(|_| price["currency"] == "USD")?;
    let (whole, cents) = match amount.split_once('.') {
        Some((whole, cents)) => (whole, Some(cents)),
        None => (amount, None),
    };
    let digits = |text: &str, most: usize| {
        let fits = (1..=most).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit());
        fits.then(|| text.parse::<i64>().ok()).flatten()
    };
    let part = match cents {
        None => 0,
        Some(cents) if cents.len() == 1 => digits(cents, 1)? * 10,
        Some(cents) => digits(cents, 2)?,
    };
    Some(Price {
        minor: digits(whole, 12)? * 100 + part,
        currency: "USD".into(),
    })
}

/// Where eBay keeps an offer.
pub fn path(offer: &str) -> String {
    format!("{INVENTORY}/offer/{}", component(offer))
}

/// Where a listing is ended. eBay lists it again under a new number.
pub fn end_path(offer: &str) -> String {
    format!("{}/withdraw", path(offer))
}

/// What differs from what eBay shows.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Change {
    pub quantity: Option<i64>,
    pub price: Option<Price>,
}

impl Change {
    /// `changeEbayOffer`'s request, its members in the incumbent's order. eBay caps an
    /// offer at its item's stock, so both numbers move together.
    pub fn body(&self, sku: &str, offer: &str) -> String {
        let quoted = |text: &str| Value::from(text).to_string();
        let (mut stock, mut terms) = (String::new(), String::new());
        if let Some(quantity) = self.quantity {
            let sku = quoted(sku);
            stock =
                format!(r#""sku":{sku},"shipToLocationAvailability":{{"quantity":{quantity}}},"#);
            terms = format!(r#","availableQuantity":{quantity}"#);
        }
        if let Some(price) = &self.price {
            let (currency, value) = (quoted(&price.currency), amount(price.minor));
            terms += &format!(r#","price":{{"currency":{currency},"value":"{value}"}}"#);
        }
        let offer = quoted(offer);
        format!(r#"{{"requests":[{{{stock}"offers":[{{"offerId":{offer}{terms}}}]}}]}}"#)
    }
}

/// `(amountMinor / 100).toFixed(2)`.
pub fn amount(minor: i64) -> String {
    js::to_fixed_2(minor as f64 / 100.0)
}

/// `call`: what a success says. Without a readable answer the next attempt reads the
/// listing again before it changes anything.
pub fn said(answered: Option<Answered>) -> Result<Value, Refusal> {
    let answered = answered.ok_or(Refusal::Unavailable)?;
    if answered.ok() {
        Ok(answered.body)
    } else {
        Err(Refusal::of(answered.status.into(), &answered.ids))
    }
}

/// Whether eBay made a change. It answers for each part, and a refused part does not
/// make the whole answer an error.
pub fn changed(answer: &Value) -> Result<(), Refusal> {
    let Some(parts) = answer["responses"]
        .as_array()
        .filter(|parts| !parts.is_empty())
    else {
        let errors = &answer["errors"];
        return Err(if truthy(errors) {
            Refusal::of(400.0, &error_ids(errors))
        } else {
            Refusal::Unavailable
        });
    };
    let taken = |part: &&Value| {
        let status = part["statusCode"].as_f64();
        status == Some(200.0) || status == Some(204.0)
    };
    match parts.iter().find(|part| !taken(part)) {
        None => Ok(()),
        Some(part) => Err(Refusal::of(
            number(&part["statusCode"]),
            &error_ids(&part["errors"]),
        )),
    }
}

/// Whether eBay ended the listing. It leaves the number out when it did not.
pub fn ended(answer: &Value) -> Result<(), Refusal> {
    let ended = text(&answer["listingId"]).map(drop);
    ended.ok_or(Refusal::Unavailable)
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => false,
        Value::String(text) => !text.is_empty(),
        Value::Number(number) => number.as_f64() != Some(0.0),
        _ => true,
    }
}

/// `Number(statusCode)`, as far as it can name a status.
pub(crate) fn number(value: &Value) -> f64 {
    let read = match value {
        Value::String(text) => js::trim(text).parse().ok(),
        other => other.as_f64(),
    };
    read.unwrap_or(f64::NAN)
}
