//! What a Sell List holds after its events, and what a change makes of it: `domain.ts` of the Sell List,
//! as far as a request changes its lines.

use crate::{
    Row,
    cart_state::{Refused, event, is_whole, listed, number, trimmed},
};
use chase_sets_event_store::{NewEvent, Stored};
use serde_json::{Value, json};

const ADDED: &str = "checkout.sell-list.line-added";
const QUANTITY: &str = "checkout.sell-list.line-quantity-set";
const REMOVED: &str = "checkout.sell-list.line-removed";
pub(crate) const CONFIRMED: &str = "checkout.sell-list.checkout-confirmed";

pub(crate) const NOT_YOURS: &str = "Sell list is owned by a different account.";
pub(crate) const NO_LINE: &str = "Sell list line not found.";
pub(crate) const UNCOUNTED: &str = "Sell list quantity must be a positive whole number.";
pub(crate) const UNNAMED: &str =
    "Selected offer sell-list lines must reference an Offer and exact Listing.";
pub(crate) const INCOMPLETE: &str =
    "Selected Offer and Listing prices must be complete, versioned, and use the same currency.";

/// `CheckoutSellListState`, without what was confirmed.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct List {
    pub seller: Option<String>,
    /// Each as the event that added it says, with what later ones changed.
    pub lines: Vec<Row>,
}

/// What a line for an Offer takes from it and from the Listing it is sold from. For a product they are
/// empty, but for the names of an Offer and a Listing somebody sent along.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Terms {
    pub offer: Option<String>,
    pub listing: Option<String>,
    pub buyer: Option<String>,
    pub buyer_name: Option<String>,
    pub quantity: f64,
    pub offered: Price,
    pub listed: Price,
}

/// An amount as it was read, and the version of what it was read from.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Price {
    pub amount: Option<String>,
    pub currency: Option<String>,
    pub version: Option<i64>,
}

/// What somebody wants to sell, with the words the Catalog has for it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Sale {
    pub is_offer: bool,
    pub terms: Terms,
    pub item: String,
    pub product: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub options: Vec<(String, String)>,
    pub summary: Option<String>,
    /// Whether what no Offer takes becomes a Listing.
    pub is_listed_else: bool,
    pub minimum: Option<String>,
}

impl List {
    /// None for a history that cannot be read.
    pub fn of(history: &[Stored]) -> Option<Self> {
        let mut list = Self::default();
        for event in history {
            list.take(&event.kind, event.payload.as_object()?)?;
        }
        Some(list)
    }

    /// `evolveCheckoutSellList`. None for an event it cannot fold.
    pub fn take(&mut self, kind: &str, data: &Row) -> Option<()> {
        let seller = || data.get("sellerAccountId")?.as_str().map(str::to_owned);
        let id = data.get("lineId");
        match kind {
            ADDED => {
                self.seller = seller();
                self.lines.push(data.clone());
            }
            QUANTITY => {
                let quantity = data.get("quantity")?;
                let of_it = |line: &&mut Row| line.get("lineId") == id;
                for line in self.lines.iter_mut().filter(of_it) {
                    line.insert("quantity".into(), quantity.clone());
                }
            }
            REMOVED => self.lines.retain(|line| line.get("lineId") != id),
            CONFIRMED => {
                let completed = data.get("completedLineIds")?.as_array()?;
                let remaining = data.get("remainingLineQuantities")?.as_array()?;
                self.seller = seller();
                let is_sold = |id: &Value| completed.contains(id);
                self.lines
                    .retain(|line| !line.get("lineId").is_some_and(is_sold));
                for line in &mut self.lines {
                    let of_it = |left: &&Value| left.get("lineId") == line.get("lineId");
                    let left = remaining.iter().rev().find(of_it);
                    let left = left.and_then(|left| left.get("quantity"));
                    let is_some = |left: &&Value| left.as_f64().is_some_and(|left| left != 0.0);
                    if let Some(left) = left.filter(is_some) {
                        line.insert("quantity".into(), left.clone());
                    }
                }
            }
            _ => return None,
        }
        Some(())
    }

    pub fn line(&self, id: &str) -> Option<&Row> {
        self.lines.iter().find(|line| says(line, "lineId", id))
    }

    /// The line that is of the same Offer, or for the same product under the same wishes.
    pub fn same(&self, sale: &Sale) -> Option<&Row> {
        let offer = sale.terms.offer.as_deref().filter(|_| sale.is_offer);
        self.lines.iter().find(|line| match offer {
            Some(offer) => says(line, "offerId", offer),
            None => {
                let minimum = line.get("minimumListingPriceAmount");
                is_product(line)
                    && says(line, "productId", &sale.product)
                    && says(line, "fallbackMode", fallback(sale.is_listed_else))
                    && minimum.and_then(Value::as_str) == sale.minimum.as_deref()
            }
        })
    }

    /// `AddSellListLine`
    pub fn add(&self, seller: &str, line: &str, sale: &Sale) -> Result<NewEvent, Refused> {
        let refuse = |why: &str| Err(why.to_owned());
        if self.seller.as_deref().is_some_and(|by| by != seller) {
            return refuse(NOT_YOURS);
        }
        if self.line(line).is_some() {
            return refuse("Sell list line has already been added.");
        }
        let terms = &sale.terms;
        let (offer, listing) = (text(&terms.offer), text(&terms.listing));
        if sale.is_offer && (offer.is_none() || listing.is_none()) {
            return refuse(UNNAMED);
        }
        let (offered, listed_at) = (terms.offered.recorded(), terms.listed.recorded());
        let is_same_currency = offered.currency == listed_at.currency;
        if sale.is_offer && !(offered.is_whole() && listed_at.is_whole() && is_same_currency) {
            return refuse(INCOMPLETE);
        }
        let named = |text: &str, why: &str| {
            let text = trimmed(Some(text)).map(str::to_owned);
            text.ok_or_else(|| why.to_owned())
        };
        let item = named(&sale.item, "Sell list lines must reference a catalog item.")?;
        let product = named(&sale.product, "Sell list lines must reference a product.")?;
        let title = named(
            &sale.title,
            "Sell list lines must include an item title snapshot.",
        )?;
        Ok(event(
            ADDED,
            json!({
                "sellerAccountId": seller,
                "lineId": line,
                "lineType": if sale.is_offer { OFFER } else { PRODUCT },
                "offerId": offer,
                "listingId": listing,
                "buyerAccountId": text(&terms.buyer),
                "buyerDisplayName": text(&terms.buyer_name),
                "offerPriceAmount": offered.amount,
                "offerPriceCurrencyCode": offered.currency,
                "offerStreamVersion": offered.version,
                "listingPriceAmount": listed_at.amount,
                "listingPriceCurrencyCode": listed_at.currency,
                "listingStreamVersion": listed_at.version,
                "catalogItemId": item,
                "productId": product,
                "itemTitle": title,
                "itemSubtitle": text(&sale.subtitle),
                "selectedOptions": listed(&sale.options),
                "productSummary": text(&sale.summary),
                "quantity": counted(terms.quantity)?,
                "fallbackMode": fallback(sale.is_listed_else),
                "minimumListingPriceAmount": text(&sale.minimum),
            }),
        ))
    }

    /// `SetSellListLineQuantity`
    pub fn count(&self, line: &str, quantity: f64) -> Result<NewEvent, Refused> {
        let of = self.held(line)?;
        let quantity = counted(quantity)?;
        let data = json!({ "sellerAccountId": of, "lineId": line, "quantity": quantity });
        Ok(event(QUANTITY, data))
    }

    /// `RemoveSellListLine`
    pub fn remove(&self, line: &str) -> Result<NewEvent, Refused> {
        let of = self.held(line)?;
        let data = json!({ "sellerAccountId": of, "lineId": line });
        Ok(event(REMOVED, data))
    }

    /// Whose the line says it is.
    fn held(&self, line: &str) -> Result<Value, Refused> {
        let line = self.line(line).ok_or_else(|| NO_LINE.to_owned())?;
        Ok(line.get("sellerAccountId").cloned().unwrap_or_default())
    }
}

const OFFER: &str = "selected-offer";
const PRODUCT: &str = "product";

impl Price {
    fn recorded(&self) -> Self {
        Self {
            amount: text(&self.amount),
            currency: text(&self.currency).map(|code| code.to_uppercase()),
            version: self.version,
        }
    }

    fn is_whole(&self) -> bool {
        self.amount.is_some()
            && self.currency.as_deref().is_some_and(is_code)
            && self.version.is_some_and(|version| version > 0)
    }

    /// Whether a line has this price under these names.
    fn is_of(&self, line: &Row, [amount, currency, version]: [&str; 3]) -> bool {
        let code = self.currency.as_deref().map(str::to_uppercase);
        is(line, amount, json!(self.amount))
            && is(line, currency, json!(code))
            && is(line, version, json!(self.version))
    }
}

impl Terms {
    /// `sameSelectedOffer`: whether a line has these already. Terms that name no Listing were not read.
    pub fn are_of(&self, line: &Row) -> bool {
        self.listing.is_none()
            || is(line, "listingId", json!(self.listing))
                && is(line, "quantity", json!(self.quantity))
                && self.offered.is_of(line, OFFERED)
                && self.listed.is_of(line, LISTED)
    }
}

pub(crate) const OFFERED: [&str; 3] = [
    "offerPriceAmount",
    "offerPriceCurrencyCode",
    "offerStreamVersion",
];
pub(crate) const LISTED: [&str; 3] = [
    "listingPriceAmount",
    "listingPriceCurrencyCode",
    "listingStreamVersion",
];

fn is(line: &Row, name: &str, now: Value) -> bool {
    let held = line.get(name).unwrap_or(&Value::Null);
    match (held.as_f64(), now.as_f64()) {
        (Some(held), Some(now)) => held == now,
        _ => *held == now,
    }
}

/// `normalizeOptionalText`
fn text(text: &Option<String>) -> Option<String> {
    trimmed(text.as_deref()).map(str::to_owned)
}

fn says(line: &Row, name: &str, text: &str) -> bool {
    line.get(name).is_some_and(|said| said == text)
}

pub fn is_product(line: &Row) -> bool {
    says(line, "lineType", PRODUCT)
}

pub fn quantity(line: &Row) -> f64 {
    let quantity = line.get("quantity").and_then(Value::as_f64);
    quantity.unwrap_or(f64::NAN)
}

fn fallback(is_listed: bool) -> &'static str {
    if is_listed { "create-listing" } else { "none" }
}

/// `/^[A-Z]{3}$/`
fn is_code(code: &str) -> bool {
    code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase())
}

fn counted(quantity: f64) -> Result<Value, Refused> {
    match is_whole(quantity) {
        true => Ok(number(quantity)),
        false => Err(UNCOUNTED.into()),
    }
}

#[cfg(test)]
mod tests;
