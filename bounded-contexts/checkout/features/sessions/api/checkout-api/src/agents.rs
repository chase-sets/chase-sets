//! What agents are told of a checkout. [`TOOLS`] is what they call of a cart at `/mcp`. The rest is what one
//! that shops reads of a session and does with it: `checkout/support/ucp-support/checkout.ts`.
//! What its orders are, and what it would come to now, are Ordering's to say, so the host asks that context
//! before it asks for what is [told](AgentCheckouts::told).

mod changes;
pub(crate) mod session_tools;
pub(crate) mod tools;

pub use changes::{Begin, said_of};
pub use session_tools::SESSION_TOOLS;
pub use tools::TOOLS;

use crate::{
    NAME, Row,
    others::Others,
    payments::SUMMARY,
    routes::GUEST,
    session_change::{OVERTAKEN, TOO_LARGE},
    session_state::{Stop, says},
    sessions,
};
use chase_sets_agent_documents_api::envelope::{Message, checkout, error};
use chase_sets_api_mounts::{
    Caller, Failed, Hosted, Setting,
    launch::{CLOSED, Checkout},
    money,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use serde_json::{Map, Value, json};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

const SIGNED_OUT: &str = "UCP checkout requires a linked buyer account.";
const FORBIDDEN: &str = "The linked buyer account cannot manage this checkout session.";
const REFUSED: &str = "The checkout request could not be completed.";
const UNQUOTED: &str = "The requested checkout was not found.";
/// The code of every failure that has none of its own.
const INVALID: &str = "validation_failed";
/// How long an agent may hand a buyer over: `handoffTtlMs`.
const LASTS: i64 = 6 * 60 * 60 * 1_000;
/// `Number.MAX_SAFE_INTEGER`
const MOST: i64 = (1 << 53) - 1;

/// What the host has to be told. Without it nobody could tell whether a buyer may go on.
pub const SETTINGS: &[Setting] = &[Setting {
    name: CLOSED,
    is_needed: true,
}];

/// A purchase as Ordering has it, with its lines.
pub type Purchase = (Map<String, Value>, Vec<Map<String, Value>>);

pub struct AgentCheckouts {
    db: Pool,
    checkout: Checkout,
    others: Others,
}

/// Why an agent is told of no checkout.
#[derive(Debug)]
pub enum Untold {
    /// What it is told instead.
    Refused(Value),
    /// Something failed here. Nobody knows whether what it changed was stored.
    Failed(Failed),
}

/// A checkout that its buyer's agent asked for, at the moment it did.
#[derive(Debug)]
pub struct Found {
    session: Row,
    buyer: String,
    now: i64,
}

impl Found {
    fn now(session: Row, buyer: &str) -> Self {
        Self {
            session,
            buyer: buyer.to_owned(),
            now: now(),
        }
    }

    pub fn buyer(&self) -> &str {
        &self.buyer
    }

    /// The orders that came of it.
    pub fn orders(&self) -> Vec<&str> {
        let orders = self.session.get("order_ids").and_then(Value::as_array);
        let orders = orders.into_iter().flatten();
        orders.filter_map(Value::as_str).collect()
    }

    fn lines(&self) -> &[Value] {
        let lines = self.session.get("lines").and_then(Value::as_array);
        lines.map(Vec::as_slice).unwrap_or_default()
    }

    fn text(&self, column: &str) -> Option<&str> {
        let text = self.session.get(column).and_then(Value::as_str);
        text.filter(|text| !text.is_empty())
    }

    fn is_cancelled(&self) -> bool {
        says(self.session.get("cancelled_at"))
    }

    /// `isExpiredHandoff`
    fn is_expired(&self) -> bool {
        let until = self.text("handoff_expires_at").map(time::parse);
        let is_past = matches!(until, Some(Parsed::Ms(until)) if self.now >= until);
        is_past && self.orders().is_empty()
    }

    /// It is asked as a purchase of the first line, whatever the checkout is of.
    fn asks(&self) -> Option<Value> {
        if !self.orders().is_empty() || self.is_cancelled() || self.is_expired() {
            return None;
        }
        let mut body = json!({ "sourceType": "buy-now", "lines": [self.lines().first()] });
        for (name, column) in [
            ("checkoutSessionId", "session_id"),
            ("shippingOption", "shipping_option"),
            ("optimizationGoal", "optimization_goal"),
        ] {
            if let Some(value) = self.session.get(column) {
                body[name] = value.clone();
            }
        }
        Some(body)
    }

    /// What its buyer offered for a Listing.
    fn offered(&self, listing: &str) -> Option<&str> {
        let mut lines = self.lines().iter();
        let line = lines.find(|line| line["listingId"] == listing)?;
        line["offerPriceAmount"].as_str()
    }

    /// Whether a quote leaves out the price of something in it.
    fn lacks_a_price(&self, quote: &Value) -> bool {
        let listings = self.lines().iter().map(|line| line["listingId"].as_str());
        let mut listings = listings.flatten().filter(|listing| !listing.is_empty());
        listings.any(|listing| self.offered(listing).is_none() && quoted(quote, listing).is_none())
    }
}

/// What an agent is told instead of a checkout it reads. The reason goes to the log alone.
pub fn failed(why: &Failed) -> Value {
    tracing::warn!(
        r#type = "checkout.agent.read-failed",
        reason = %why,
        "An agent's checkout could not be read."
    );
    refused()
}

/// The same where nothing went wrong but what was asked.
pub fn refused() -> Value {
    refused_as(INVALID)
}

fn refused_as(code: &'static str) -> Value {
    error(Message::error(code, REFUSED))
}

impl From<Stop> for Untold {
    /// Only what is refused in Checkout's own words has a code of its own.
    fn from(stop: Stop) -> Self {
        match stop {
            Stop::Refused {
                code: OVERTAKEN, ..
            } => Self::Refused(refused()),
            Stop::Refused {
                code: TOO_LARGE,
                message,
            } => Self::Failed(Failed(message.into())),
            Stop::Refused { code, .. } => Self::Refused(refused_as(code)),
            Stop::Failed(why) => Self::Failed(why),
        }
    }
}

impl From<Failed> for Untold {
    fn from(why: Failed) -> Self {
        Self::Failed(why)
    }
}

impl Untold {
    /// What somebody is told who only reads.
    pub fn told(self) -> Value {
        match self {
            Self::Refused(told) => told,
            Self::Failed(why) => failed(&why),
        }
    }
}

/// `/^chk_[0-9A-Za-z]{26,32}$/`
fn is_checkout(id: &str) -> bool {
    let rest = id.strip_prefix("chk_").unwrap_or_default();
    (26..=32).contains(&rest.len()) && rest.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn now() -> i64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    let now = since.map(|since| since.as_millis().try_into());
    now.unwrap_or(Ok(0)).unwrap_or(i64::MAX)
}

impl AgentCheckouts {
    /// The host's [`SETTINGS`] say whether anybody may check out.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            checkout: Checkout::told(hosted.setting(CLOSED)),
            others: Others::new(hosted),
        }
    }

    /// `get_checkout`, up to what the host asks Ordering.
    pub async fn find(&self, id: &str, caller: Option<&Caller>) -> Result<Found, Untold> {
        let caller = let_in(caller, "orders.view")?;
        self.load(id, caller).await
    }

    /// `loadSession`
    async fn load(&self, id: &str, caller: &Caller) -> Result<Found, Untold> {
        if !is_checkout(id) {
            return Err(Untold::Refused(refused_as("invalid_request")));
        }
        self.session(id, &caller.account_id).await
    }

    async fn session(&self, id: &str, buyer: &str) -> Result<Found, Untold> {
        let session = sessions::read(&self.db, buyer, id).await?;
        let session = session.ok_or_else(|| Untold::Refused(refused_as("not_found")))?;
        Ok(Found::now(session, buyer))
    }

    /// What Ordering is asked a checkout would come to now, while nothing has come of it. Nobody works that
    /// out while nobody may begin one.
    pub fn asks(&self, found: &Found) -> Result<Option<Value>, Untold> {
        match found.asks() {
            Some(_) if self.checkout == Checkout::Closed => Err(Untold::Refused(refused())),
            asks => Ok(asks),
        }
    }

    /// `payload`. `purchases` are those of its orders that there are, and `preview` is what Ordering answered
    /// to what it [asks](Self::asks). `own` is the origin the caller used.
    pub async fn told(
        &self,
        found: &Found,
        purchases: &[Purchase],
        preview: Option<&Value>,
        own: &str,
    ) -> Result<Value, Untold> {
        let mut payment = None;
        if let Some(id) = found.text("payment_id") {
            let of = [Bind::Text(id), Bind::Text(&found.buyer)];
            payment = all(&self.db, SUMMARY, &of).await?.into_iter().next();
        }
        let payment = payment.as_ref();
        let state = State::of(found, purchases, payment, preview);
        let own_quote = found.session.get("fulfillment_preview_snapshot");
        let own_quote = own_quote.filter(|quote| !quote.is_null());
        let has_orders = !found.orders().is_empty();
        let quote = own_quote.or(preview).filter(|_| !has_orders);
        // The last quote that was recorded stands in for purchases that are not there yet, for a quote there
        // is none of, and for the price of what cannot be bought any more.
        let mut kept = Value::Null;
        let is_needed = match quote {
            Some(quote) => own_quote.is_none() && found.lacks_a_price(quote),
            None => !has_all(&found.orders(), purchases),
        };
        if is_needed {
            let id = found.text("session_id").ok_or_else(unread)?;
            kept = sessions::last_quote(&self.db, &found.buyer, id).await?;
        }
        let kept = Some(&kept).filter(|kept| !kept.is_null());
        let quote = match (quote, kept) {
            (Some(quote), kept) => Quote::Previewed(quote, kept),
            (None, Some(kept)) => Quote::Previewed(kept, None),
            (None, None) if is_needed => {
                return Ok(error(Message::error("not_found", UNQUOTED)));
            }
            (None, None) => Quote::Bought(purchases),
        };
        // An amount nobody can tell exactly is no failure that leaves anything open.
        let told = resource(found, &state, &quote, purchases, payment, own);
        Ok(told.map_or_else(|why| failed(&why), checkout))
    }
}

/// `requireCheckoutAccess`
fn let_in<'a>(caller: Option<&'a Caller>, permission: &str) -> Result<&'a Caller, Untold> {
    let refused = |code, words| Untold::Refused(error(Message::error(code, words)));
    let caller = caller.ok_or_else(|| refused("authentication_required", SIGNED_OUT))?;
    if caller.may(permission) || caller.may(GUEST) {
        Ok(caller)
    } else {
        Err(refused("authorization_forbidden", FORBIDDEN))
    }
}

/// Whether there is a purchase for each order, of which there is at least one.
fn has_all(orders: &[&str], purchases: &[Purchase]) -> bool {
    let is_there = |id: &&str| purchases.iter().any(|(order, _)| order["order_id"] == **id);
    !orders.is_empty() && orders.iter().all(is_there)
}

/// How far a checkout has come: `checkoutUcpState`.
#[derive(Debug, Eq, PartialEq)]
struct State {
    status: &'static str,
    /// The code and the words of what its buyer has to know.
    message: Option<(&'static str, &'static str)>,
}

const NOT_PAID: (&str, &str) = (
    "payment_required",
    "Payment is required to continue checkout.",
);
const NOT_CONFIRMED: (&str, &str) = (
    "payment_confirmation_required",
    "Buyer confirmation is required to continue payment.",
);
const EXPIRED: (&str, &str) = (
    "checkout_expired",
    "This checkout has expired. Start a new checkout.",
);
const UNAVAILABLE: (&str, &str) = ("item_unavailable", "This item is no longer available.");
const CANCELLED: &str = "canceled";
const COMPLETED: &str = "completed";
/// Its buyer has to go on.
const ESCALATED: &str = "requires_escalation";

impl State {
    fn of(
        found: &Found,
        purchases: &[Purchase],
        payment: Option<&Row>,
        preview: Option<&Value>,
    ) -> Self {
        let is = |status, message| Self { status, message };
        let orders = found.orders();
        let is_whole = orders.len() == purchases.len() && has_all(&orders, purchases);
        let every = |is: fn(&Row) -> bool| is_whole && purchases.iter().all(|(order, _)| is(order));
        if found.is_cancelled() || every(|order| order["status"] == "cancelled") {
            return is(CANCELLED, None);
        }
        if every(|order| says(order.get("ready_for_fulfillment_at"))) {
            return is(COMPLETED, None);
        }
        if found.is_expired() {
            return is(CANCELLED, Some(EXPIRED));
        }
        if !orders.is_empty() {
            let paid = payment.and_then(|payment| payment["status"].as_str());
            return match paid {
                Some("captured") => is("complete_in_progress", None),
                Some("pending-confirmation") => is(ESCALATED, Some(NOT_CONFIRMED)),
                _ => is(ESCALATED, Some(NOT_PAID)),
            };
        }
        let has = |name: &str| {
            let list = preview.and_then(|preview| preview[name].as_array());
            list.is_some_and(|list| !list.is_empty())
        };
        let is_short =
            !has("readyLineKeys") || has("unavailableLines") || has("unavailableLineKeys");
        if preview.is_some() && is_short {
            return is("incomplete", Some(UNAVAILABLE));
        }
        is(ESCALATED, Some(NOT_PAID))
    }
}

/// What a checkout comes to: `CheckoutUcpQuote`.
enum Quote<'a> {
    Bought(&'a [Purchase]),
    /// A quote of Ordering's, and another for what that one has no price of.
    Previewed(&'a Value, Option<&'a Value>),
}

/// The kinds of a checkout's totals, with the name each has in a quote and of a purchase.
const TOTALS: [(&str, &str, &str); 4] = [
    ("subtotal", "itemSubtotalAmount", "item_subtotal_amount"),
    ("fulfillment", "shippingAmount", "shipping_charge_amount"),
    ("tax", "salesTaxAmount", "sales_tax_amount"),
    ("total", "totalAmount", "total_amount"),
];

impl Quote<'_> {
    fn total(&self, in_a_quote: &str, of_a_purchase: &str) -> Result<i64, Failed> {
        let purchases = match self {
            Self::Previewed(quote, _) => return cents(quote["totals"].get(in_a_quote)),
            Self::Bought(purchases) => purchases.iter(),
        };
        let mut sum = 0;
        for (order, _) in purchases {
            sum = money::within(sum + cents(order.get(of_a_purchase))?).ok_or_else(unread)?;
        }
        Ok(sum)
    }

    fn price(&self, listing: &str) -> Option<&Value> {
        match self {
            Self::Previewed(quote, other) => {
                let other = || quoted((*other)?, listing);
                quoted(quote, listing).or_else(other)
            }
            Self::Bought(purchases) => {
                let mut lines = purchases.iter().flat_map(|(_, lines)| lines);
                let line = lines.find(|line| line["listing_id"] == listing)?;
                line.get("unit_price_amount")
            }
        }
    }
}

/// `previewLinePrice`
fn quoted<'a>(quote: &'a Value, listing: &str) -> Option<&'a Value> {
    let groups = quote["sellerGroups"].as_array().into_iter().flatten();
    let mut lines = groups
        .filter_map(|group| group["lines"].as_array())
        .flatten();
    let line = lines.find(|line| line["listingId"] == listing)?;
    let price = line.get("estimatedUnitPriceAmount");
    price.filter(|price| !price.is_null())
}

/// `exactMinorUnits`
fn cents(amount: Option<&Value>) -> Result<i64, Failed> {
    let amount = amount.and_then(Value::as_str).map(js::trim);
    let amount = amount.filter(|amount| !amount.starts_with('-'));
    amount.and_then(money::cents).ok_or_else(unread)
}

/// `checkoutUcpResource`
fn resource(
    found: &Found,
    state: &State,
    quote: &Quote<'_>,
    purchases: &[Purchase],
    payment: Option<&Row>,
    own: &str,
) -> Result<Map<String, Value>, Failed> {
    let id = found.text("session_id").ok_or_else(unread)?;
    // All but the page to go on at are told as `URL` writes them, which leaves out a usual port.
    let site = Url::parse(own).map_err(|_| unread())?;
    let site = site.origin().ascii_serialization();
    let currency = payment.and_then(|payment| payment["currency_code"].as_str());
    let currency = currency.map(|code| js::trim(code).to_uppercase());
    let currency = currency.filter(|code| !code.is_empty());
    let lines = found.lines().iter().enumerate();
    let lines = lines.map(|(at, line)| self::line(found, quote, at, line));
    let lines: Vec<Value> = lines.collect::<Result<_, _>>()?;
    let mut totals = Vec::new();
    for (kind, in_a_quote, of_a_purchase) in TOTALS {
        let amount = quote.total(in_a_quote, of_a_purchase)?;
        totals.push(json!({ "type": kind, "amount": amount }));
    }
    let mut told = Map::new();
    let mut say = |name: &str, value: Value| _ = told.insert(name.into(), value);
    say("id", id.into());
    say("status", state.status.into());
    say("currency", currency.unwrap_or_else(|| "USD".into()).into());
    say("line_items", lines.into());
    say("totals", totals.into());
    say(
        "links",
        json!([
            { "type": "terms_of_service", "url": format!("{site}/terms") },
            { "type": "privacy_policy", "url": format!("{site}/privacy") },
        ]),
    );
    if let Some(message) = state.message {
        let (code, words) = message;
        let mut warning = json!({ "type": "warning", "code": code, "content": words });
        if message == UNAVAILABLE {
            warning["path"] = "$.line_items[0]".into();
        }
        say("messages", json!([warning]));
    }
    if state.status == ESCALATED {
        let page = format!("{own}/checkout/buy/session/{id}");
        say("continue_url", page.into());
    }
    let orders = found.orders();
    if ![CANCELLED, COMPLETED].contains(&state.status) {
        if orders.is_empty() {
            if let Some(until) = found.text("handoff_expires_at") {
                say("expires_at", until.into());
            }
        } else {
            let until = time::iso(found.now + LASTS).ok_or_else(unread)?;
            say("expires_at", until.into());
        }
    }
    if state.status == COMPLETED {
        let [first, rest @ ..] = &orders[..] else {
            return Err(unread());
        };
        let mut bought = purchases.iter().map(|(order, _)| order);
        let order = bought.find(|order| order["order_id"] == *first);
        let label = order.and_then(|order| order["display_reference"].as_str());
        let mut told = json!({ "id": first });
        if let Some(label) = label.filter(|label| !label.is_empty()) {
            told["label"] = label.into();
        }
        told["permalink_url"] = if rest.is_empty() {
            format!("{site}/account/purchases/{first}")
        } else {
            format!("{site}/account/purchases")
        }
        .into();
        say("order", told);
    }
    Ok(told)
}

fn line(found: &Found, quote: &Quote<'_>, at: usize, line: &Value) -> Result<Value, Failed> {
    let said = |name: &str| line.get(name).filter(|said| !said.is_null());
    let listing = line["listingId"].as_str().unwrap_or_default();
    let price = match found.offered(listing) {
        Some(offered) => cents(Some(&offered.into()))?,
        None => cents(quote.price(listing))?,
    };
    let quantity = line["quantity"].as_i64().ok_or_else(unread)?;
    let total = price.checked_mul(quantity);
    let total = total.filter(|total| (0..=MOST).contains(total));
    let total = total.ok_or_else(unread)?;
    let id = said("cartLineId").or_else(|| said("listingId")).cloned();
    let mut item = json!({ "id": listing });
    let title = said("itemTitle").or_else(|| said("productSummary"));
    if let Some(title) = title.or_else(|| line.get("listingId")) {
        item["title"] = title.clone();
    }
    item["price"] = price.into();
    Ok(json!({
        "id": id.unwrap_or_else(|| format!("line_{}", at + 1).into()),
        "item": item,
        "quantity": quantity,
        "totals": [
            { "type": "subtotal", "amount": total },
            { "type": "total", "amount": total },
        ],
    }))
}

#[cfg(test)]
mod tests;
