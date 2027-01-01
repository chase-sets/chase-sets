//! What a cart costs delivered: `delivered-quote.ts` of the cart, and the rule it asks of
//! `delivery-serviceability.ts`.
//!
//! Ordering says what the cart comes to at the first address its buyer has saved, and Payments what paying
//! that by card costs. Both are asked for the cart as it stands, and for the cheaper Listing where there is
//! one, which is only offered where it is cheaper delivered.

use crate::{
    cart,
    cart_state::listed,
    others::Others,
    readiness::{self, Line, Reading, Snapshot},
    session_start::Draft,
};
use chase_sets_api_mounts::{Caller, Failed, money, rows::unread};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};
use tokio::time::{Instant, timeout_at};

/// `CART_QUOTE_TIMEOUT_MS`: for the address and both quotes together.
const LIMIT: Duration = Duration::from_secs(3);
const DOLLARS: &str = "USD";
const CARD: &str = "card";

const NOT_READY: &str = "cart-not-ready";
const NO_DESTINATION: &str = "destination-required";
const UNSERVED: &str = "destination-unavailable";
const UNFULFILLED: &str = "fulfillment-unavailable";
const NO_FEES: &str = "fees-unavailable";
const TOO_LATE: &str = "quote-timeout";

/// The cart that is quoted, and who asks.
pub struct Asked<'a> {
    pub caller: &'a Caller,
    pub others: &'a Others,
    pub lines: &'a [Line<'a>],
    pub reading: &'a Reading,
}

/// Where it goes, as far as anybody can say.
enum Destination {
    Saved(Value),
    /// The buyer has saved none.
    Missing,
    Unknown,
}

impl Destination {
    /// The address, where something can be sent there.
    fn served(&self) -> Result<&Value, &'static str> {
        match self {
            Self::Missing => Err(NO_DESTINATION),
            Self::Saved(address) if unserved(address).is_none() => Ok(address),
            Self::Saved(_) | Self::Unknown => Err(UNSERVED),
        }
    }
}

/// `Allocation`, and what it comes to in cents where that is known.
struct Allocation {
    told: Value,
    total: Option<i64>,
}

impl Asked<'_> {
    /// `readCartDeliveredQuote`
    pub async fn quote(
        &self,
        address: impl Future<Output = Result<Option<Value>, Failed>>,
    ) -> Result<Value, Failed> {
        let deadline = Instant::now() + LIMIT;
        let Reading {
            loaded,
            declined,
            accepted,
        } = self.reading;
        let (destination, is_late) = match timeout_at(deadline, address).await {
            Ok(Ok(Some(address))) => (Destination::Saved(address), false),
            Ok(Ok(None)) => (Destination::Missing, false),
            Ok(Err(failed)) => {
                tracing::warn!("a cart is quoted without its address: {}", failed.0);
                (Destination::Unknown, false)
            }
            Err(_) => (Destination::Unknown, true),
        };
        let candidate = async {
            match accepted {
                Some(accepted) => self.allocation(accepted, &destination).await.map(Some),
                None => Ok(None),
            }
        };
        let both = async { tokio::try_join!(self.allocation(declined, &destination), candidate) };
        let both = match is_late {
            true => None,
            false => timeout_at(deadline, both).await.ok(),
        };
        let Some(both) = both else {
            let is_saved = matches!(destination, Destination::Saved(_));
            let current = missing(loaded, TOO_LATE)?.told;
            let compared = (current, Value::Null, "unavailable", unavailable());
            return Ok(told(loaded, is_saved, compared));
        };
        let compared = compared(loaded, both?);
        Ok(told(declined, destination.served().is_ok(), compared))
    }

    /// `quoteAllocation`
    async fn allocation(
        &self,
        snapshot: &Snapshot,
        destination: &Destination,
    ) -> Result<Allocation, Failed> {
        let subtotal = readiness::subtotal(snapshot)?;
        if subtotal["currency"] != DOLLARS
            || !snapshot.has_groups
            || snapshot.included.len() != self.lines.len()
        {
            return missing(snapshot, NOT_READY);
        }
        let address = match destination.served() {
            Ok(address) => address,
            Err(reason) => return missing(snapshot, reason),
        };
        let lines = cart::bought(self.lines, snapshot)?;
        let id = snapshot.body["snapshotId"].as_str().ok_or_else(unread)?;
        let body = json!({
            "checkoutSessionId": format!("cart-preview:{id}"),
            "sourceType": "cart-checkout",
            "shippingOption": "standard",
            "shippingAddress": address,
            "optimizationGoal": "lowest-total",
            "lines": lines.iter().map(session_line).collect::<Value>(),
        });
        let previews = &self.others.previews;
        let preview = match previews.preview(&self.caller.account_id, &body).await {
            Ok(answer) if answer.status.is_success() => answer.body,
            Ok(_) => return missing(snapshot, UNFULFILLED),
            Err(failed) => {
                tracing::warn!("a cart could not be previewed: {}", failed.0);
                return missing(snapshot, UNFULFILLED);
            }
        };
        let Some(parcels) = parcels(&preview, &lines, &snapshot.body) else {
            return missing(snapshot, UNFULFILLED);
        };
        let fee = self.fee(Amounts::of(&parcels).total()).await;
        allocated(&snapshot.body, &parcels, fee)
    }

    /// `previewFees`: what paying this much by card costs.
    async fn fee(&self, amount: i64) -> Option<i64> {
        let told = money::amount(amount);
        match self.others.fees.by_card(self.caller, &told).await {
            Ok(answer) if answer.status.is_success() => charged(&answer.body, amount),
            Ok(_) => None,
            Err(failed) => {
                tracing::warn!("a cart is quoted without its fee: {}", failed.0);
                None
            }
        }
    }
}

/// The fee of a status that is about this amount and a card.
fn charged(status: &Value, amount: i64) -> Option<i64> {
    let told = money::amount(amount);
    let fee = &status["marketplace_checkout_fee"];
    let cents = |name: &str| money::cents(fee[name].as_str()?);
    let currency = status["currency_code"].as_str()?;
    let charged = cents("marketplace_checkout_fee_amount")?;
    let is_it = status["can_start_payment"] == true
        && currency.eq_ignore_ascii_case(DOLLARS)
        && status["amount"] == *told
        && fee["payment_method_category"] == CARD
        && fee["external_basis_amount"] == *told
        && cents("total_amount")? == amount + charged;
    is_it.then_some(charged)
}

fn exact(cents: i64) -> Value {
    json!({ "state": "exact", "amount": money::amount(cents) })
}

fn estimated(cents: i64) -> Value {
    json!({ "state": "estimated", "amount": money::amount(cents) })
}

fn unavailable() -> Value {
    json!({ "state": "unavailable", "amount": null })
}

/// The cart as it stands, the cheaper one, how they compare and what the cheaper one saves.
type Compared = (Value, Value, &'static str, Value);

/// One that saves nothing is not told, and the cart is told as nobody has decided about it.
fn compared(
    loaded: &Snapshot,
    (mut current, candidate): (Allocation, Option<Allocation>),
) -> Compared {
    let least = candidate.as_ref().and_then(|candidate| candidate.total);
    let saved = current.total.zip(least).map(|(now, then)| now - then);
    match (candidate, saved) {
        (Some(candidate), Some(saved)) if saved > 0 => {
            (current.told, candidate.told, "lower", estimated(saved))
        }
        (candidate, saved) => {
            let comparison = match (candidate, saved) {
                (None, _) => "no-candidate",
                (_, None) => "unavailable",
                _ => "not-lower",
            };
            current.told["snapshotId"] = loaded.body["snapshotId"].clone();
            (current.told, Value::Null, comparison, unavailable())
        }
    }
}

/// `CartDeliveredQuote`
fn told(
    of: &Snapshot,
    is_first_saved: bool,
    (current, alternative, comparison, savings): Compared,
) -> Value {
    json!({
        "currency": DOLLARS,
        "shippingOption": "standard",
        "paymentMethodCategory": CARD,
        "requestedBalanceCreditAmount": "0.00",
        "sourceRevision": of.body["sourceRevision"],
        "destination": if is_first_saved { "first-saved" } else { "unavailable" },
        "current": current,
        "alternative": alternative,
        "comparison": comparison,
        "savings": savings,
    })
}

/// `unavailableAllocation`
fn missing(snapshot: &Snapshot, reason: &str) -> Result<Allocation, Failed> {
    let subtotal = readiness::subtotal(snapshot)?;
    let items = match subtotal["currency"] == DOLLARS {
        true => json!({ "state": "estimated", "amount": subtotal["amount"] }),
        false => unavailable(),
    };
    let groups = snapshot.body["fulfillmentGroups"].as_array();
    let sellers = groups.ok_or_else(unread)?.iter().map(|group| {
        json!({
            "items": unavailable(),
            "shipping": unavailable(),
            "tax": unavailable(),
            "fees": unavailable(),
            "deliveredTotal": unavailable(),
            "groupId": group["groupId"],
            "deliveryEstimate": null,
        })
    });
    let told = json!({
        "items": items,
        "shipping": unavailable(),
        "tax": unavailable(),
        "fees": unavailable(),
        "deliveredTotal": unavailable(),
        "snapshotId": snapshot.body["snapshotId"],
        "unavailableReason": reason,
        "sellers": sellers.collect::<Value>(),
    });
    Ok(Allocation { told, total: None })
}

/// `cartLineToSessionLine`, of a line that is locked to the Listing it is bought from.
fn session_line(line: &Draft) -> Value {
    json!({
        "listingId": line.listing,
        "cartLineId": line.cart_line,
        "catalogItemId": line.item,
        "productId": line.product,
        "itemTitle": line.title,
        "itemSubtitle": line.subtitle,
        "selectedOptions": listed(&line.options),
        "productSummary": line.summary,
        "quantity": line.quantity as i64,
        "fulfillmentMode": "locked-listing",
        "lockedListingId": line.listing,
        "sellerPreferenceId": line.preference,
        "availabilityState": line.availability,
    })
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Amounts {
    items: i64,
    shipping: i64,
    tax: i64,
}

impl Amounts {
    fn total(self) -> i64 {
        self.items + self.shipping + self.tax
    }

    fn of<'a>(parcels: impl IntoIterator<Item = &'a Parcel>) -> Self {
        let add = |sum: Self, Parcel { amounts, .. }: &Parcel| Self {
            items: sum.items + amounts.items,
            shipping: sum.shipping + amounts.shipping,
            tax: sum.tax + amounts.tax,
        };
        parcels.into_iter().fold(Self::default(), add)
    }

    /// As Ordering tells them, under the name it has for what sending costs. None unless they add up.
    fn told(of: &Value, shipping: &str) -> Option<Self> {
        let cents = |name: &str| money::cents(of[name].as_str()?);
        let amounts = Self {
            items: cents("itemSubtotalAmount")?,
            shipping: cents(shipping)?,
            tax: cents("salesTaxAmount")?,
        };
        (amounts.total() == cents("totalAmount")?).then_some(amounts)
    }
}

/// What one seller sends from one place.
#[derive(Debug, PartialEq)]
struct Parcel {
    seller: String,
    amounts: Amounts,
    /// The first and the last day it may arrive.
    days: Option<(String, String)>,
}

/// What is still to be found of a Listing in what Ordering says.
struct Wanted<'a> {
    product: &'a str,
    item: &'a str,
    seller: &'a str,
    unit: i64,
    quantity: i64,
}

impl Wanted<'_> {
    /// What a line of a seller's parcel comes to, if it is some of this.
    fn sent(&mut self, line: &Value, listing: &str, seller: &str) -> Option<i64> {
        let cents = |name: &str| money::cents(line[name].as_str()?);
        let quantity = line["quantity"].as_i64().filter(|count| *count > 0)?;
        let total = cents("estimatedLineTotalAmount")?;
        // It names a line by its place, so one is known by its Listing.
        let is_locked = line["priceState"] == "locked"
            || (line["priceState"] == "available" && line["lineKey"] == listing);
        let is_it = is_locked
            && has_none(line, "materialChangeReasons")
            && line["productId"] == self.product
            && line["catalogItemId"] == self.item
            && line["sellerAccountId"] == seller
            && self.seller == seller
            && quantity <= self.quantity
            && cents("estimatedUnitPriceAmount")? == self.unit
            && self.unit.checked_mul(quantity)? == total;
        self.quantity -= quantity;
        is_it.then_some(total)
    }
}

fn has_none(of: &Value, name: &str) -> bool {
    of[name].as_array().is_some_and(Vec::is_empty)
}

/// `matchesCart`: what Ordering would send, if that is the very cart its buyer sees, with the same Listings,
/// quantities and prices. Ordering may leave a line out, or know a newer version of a Listing.
fn parcels(preview: &Value, lines: &[Draft], readiness: &Value) -> Option<Vec<Parcel>> {
    let is_whole = has_none(preview, "unavailableLineKeys")
        && has_none(preview, "unavailableLines")
        && has_none(preview, "materialChangeReasons");
    let ready = preview["readyLineKeys"].as_array()?;
    let groups = preview["sellerGroups"].as_array()?;
    let sellers = groups.iter().map(|group| group["sellerAccountId"].as_str());
    let sellers: HashSet<&str> = sellers.collect::<Option<_>>()?;
    let own = readiness["fulfillmentGroups"].as_array()?;
    if !is_whole || ready.len() != lines.len() || sellers.len() != own.len() {
        return None;
    }
    let mut wanted = wanted(lines, ready, readiness)?;
    let mut sent = Vec::with_capacity(groups.len());
    for group in groups {
        let seller = group["sellerAccountId"].as_str()?;
        let lines = group["lines"]
            .as_array()
            .filter(|lines| !lines.is_empty())?;
        let mut subtotal = 0;
        for line in lines {
            let listing = line["listingId"].as_str()?;
            let one = wanted.get_mut(listing)?;
            subtotal += one.sent(line, listing, seller)?;
            if one.quantity == 0 {
                wanted.remove(listing);
            }
        }
        let day = |name: &str| {
            let day = group["deliveryEstimate"][name].as_str();
            day.filter(|day| !day.is_empty()).map(str::to_owned)
        };
        let amounts = Amounts::told(group, "shippingChargeAmount")?;
        sent.push(Parcel {
            seller: seller.to_owned(),
            amounts: Some(amounts).filter(|amounts| amounts.items == subtotal)?,
            days: day("earliestDate").zip(day("latestDate")),
        });
    }
    let whole = Amounts::told(&preview["totals"], "shippingAmount")?;
    (wanted.is_empty() && whole == Amounts::of(&sent)).then_some(sent)
}

/// What the cart shows of each Listing. Two lines may be of the same one, if they agree about it.
fn wanted<'a>(
    lines: &'a [Draft],
    ready: &[Value],
    readiness: &'a Value,
) -> Option<HashMap<&'a str, Wanted<'a>>> {
    let mut ready: HashSet<&str> = ready.iter().filter_map(Value::as_str).collect();
    let mut all: HashMap<&str, Wanted<'_>> = HashMap::new();
    for line in lines {
        let id = line.cart_line.as_deref()?;
        let mut groups = readiness["fulfillmentGroups"].as_array()?.iter();
        let group = groups.find(|group| {
            let lines = group["lineIds"].as_array();
            lines.is_some_and(|lines| lines.iter().any(|line| line == id))
        })?;
        let mut shown = readiness["linePresentations"].as_array()?.iter();
        let price = &shown.find(|shown| shown["lineId"] == id)?["price"];
        let total = money::cents(price["amount"].as_str()?)?;
        let quantity = line.quantity as i64;
        let is_there = ready.remove(id) && price["currency"] == DOLLARS;
        if !is_there || quantity <= 0 || total % quantity != 0 {
            return None;
        }
        let mut one = Wanted {
            product: &line.product,
            item: &line.item,
            seller: group["sellerAccountId"].as_str()?,
            unit: total / quantity,
            quantity,
        };
        let listing = line.listing.as_deref().filter(|id| !id.is_empty())?;
        if let Some(prior) = all.get(listing) {
            let known = (prior.product, prior.item, prior.seller, prior.unit);
            if known != (one.product, one.item, one.seller, one.unit) {
                return None;
            }
            one.quantity += prior.quantity;
        }
        all.insert(listing, one);
    }
    Some(all)
}

/// What Ordering and Payments said, by seller. A cart has one fee, so what is told as a seller's part of it is
/// a share for the eye alone.
fn allocated(
    readiness: &Value,
    parcels: &[Parcel],
    fee: Option<i64>,
) -> Result<Allocation, Failed> {
    let whole = Amounts::of(parcels);
    let total = whole.total();
    let with_fee = |cents: i64| fee.map_or_else(unavailable, |_| estimated(cents));
    let mut names: Vec<&str> = Vec::new();
    for parcel in parcels {
        if !names.contains(&parcel.seller.as_str()) {
            names.push(&parcel.seller);
        }
    }
    let groups = readiness["fulfillmentGroups"].as_array();
    let groups = groups.ok_or_else(unread)?;
    let charged = fee.unwrap_or_default();
    let mut rest = charged;
    let mut sellers = Vec::with_capacity(names.len());
    for (at, seller) in names.iter().enumerate() {
        let own = || parcels.iter().filter(|parcel| parcel.seller == *seller);
        let amounts = Amounts::of(own());
        let share = match at + 1 == names.len() {
            true => rest,
            false => share(amounts.total(), charged, total),
        };
        rest -= share;
        let mut groups = groups.iter();
        let group = groups.find(|group| group["sellerAccountId"] == *seller);
        let days: Option<Vec<_>> = own().map(|parcel| parcel.days.as_ref()).collect();
        let estimate = days.and_then(|days| {
            let first = days.iter().map(|(first, _)| first).min()?;
            let last = days.iter().map(|(_, last)| last).max()?;
            Some(json!({ "earliestDate": first, "latestDate": last }))
        });
        sellers.push(json!({
            "groupId": group.ok_or_else(unread)?["groupId"],
            "items": exact(amounts.items),
            "shipping": exact(amounts.shipping),
            "tax": estimated(amounts.tax),
            "fees": with_fee(share),
            "deliveredTotal": with_fee(amounts.total() + share),
            "deliveryEstimate": estimate,
        }));
    }
    let told = json!({
        "snapshotId": readiness["snapshotId"],
        "unavailableReason": fee.is_none().then_some(NO_FEES),
        "items": exact(whole.items),
        "shipping": exact(whole.shipping),
        "tax": estimated(whole.tax),
        "fees": with_fee(charged),
        "deliveredTotal": with_fee(total + charged),
        "sellers": sellers,
    });
    let total = fee.map(|fee| total + fee);
    Ok(Allocation { told, total })
}

fn share(part: i64, fee: i64, total: i64) -> i64 {
    let share = i128::from(part) * i128::from(fee);
    let share = share.checked_div(i128::from(total)).unwrap_or_default();
    i64::try_from(share).unwrap_or_default()
}

/// The territories and the military posts nothing is sent to: `unsupportedDeliveryRegions`.
pub(crate) const UNSERVED_REGIONS: [&str; 11] = [
    "AA", "AE", "AP", "AS", "FM", "GU", "MH", "MP", "PR", "PW", "VI",
];

/// Why nothing can be sent there: a code and its words.
pub(crate) type Unserved = (&'static str, &'static str);
pub(crate) const NO_ADDRESS: Unserved = (
    "shipping_address_required",
    "Confirm the shipping address before creating orders.",
);
pub(crate) const NOT_SERVED: Unserved = (
    "shipping_address_unsupported",
    "This delivery region is not supported for checkout yet. Use a supported US delivery address.",
);
pub(crate) const NO_STREET: Unserved = (
    "shipping_address_restricted",
    "This delivery address is not supported for the selected shipping service. Use a street address before paying.",
);

/// `checkoutDeliveryServiceabilityIssue`
pub(crate) fn unserved(address: &Value) -> Option<Unserved> {
    let part = |name: &str| address[name].as_str().unwrap_or_default();
    let mut needed = ["name", "line1", "city", "state", "postalCode", "country"].into_iter();
    let upper = |name| js::trim(part(name)).to_uppercase();
    let street = format!("{} {}", part("line1"), part("line2"));
    if needed.any(|name| js::trim(part(name)).is_empty()) {
        return Some(NO_ADDRESS);
    }
    if upper("country") != "US" || UNSERVED_REGIONS.contains(&upper("state").as_str()) {
        return Some(NOT_SERVED);
    }
    has_post_office_box(&street).then_some(NO_STREET)
}

/// `/\bP(?:OST)?\.?\s*O(?:FFICE)?\.?\s*BOX\b/i`
fn has_post_office_box(street: &str) -> bool {
    fn after<'a>(text: &'a str, word: &str) -> Option<&'a str> {
        let head = text.get(..word.len())?;
        let is_it = head.eq_ignore_ascii_case(word);
        is_it.then(|| &text[word.len()..])
    }
    /// A word or its first letter, with or without a full stop.
    fn short<'a>(text: &'a str, first: &str, rest: &str) -> Option<&'a str> {
        let text = after(text, first)?;
        let text = after(text, rest).unwrap_or(text);
        let text = text.strip_prefix('.').unwrap_or(text);
        Some(text.trim_start_matches(js::is_whitespace))
    }
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let is_box = |text| {
        let boxed = short(short(text, "P", "OST")?, "O", "FFICE")?;
        after(boxed, "BOX").filter(|rest| !rest.starts_with(is_word))
    };
    let mut before = None;
    street.char_indices().any(|(at, c)| {
        let is_within = before.replace(c).is_some_and(is_word);
        !is_within && is_box(&street[at..]).is_some()
    })
}

#[cfg(test)]
mod tests;
