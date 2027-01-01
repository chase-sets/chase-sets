//! A channel order label's purchase, as its seller confirmed it (`confirmedPurchase` of
//! channel-fulfillment/api/postage.ts), and what paying for it records in the seller's
//! wallet (`createChannelLabelFunding`).
use crate::text;
use chase_sets_projection_runner::time::{self, Parsed};
use chase_sets_settlement_fulfillment_source_runner::wallet::{Charge, Event};
/// The wallet whose money pays for labels, and where its events are.
pub use chase_sets_settlement_fulfillment_source_runner::wallet::{
    Funding, Rule, Wallet, stream as wallet_stream,
};
pub use chase_sets_settlement_fulfillment_source_runner::{Stop, wallet::Event as WalletEvent};
use serde_json::{Value, json};

/// The events that record a confirmation: one, or a first and its parts.
pub const CONFIRMED: &str = "fulfillment.channel-postage-batch.confirmed";
pub const IN_PARTS: &str = "fulfillment.channel-postage-batch.confirmed-in-parts";
pub const PART: &str = "fulfillment.channel-postage-batch.confirmed-part";
pub const ANOTHER: &str = "fulfillment.channel-postage-batch.confirmed-another";

/// `labelHoldReason` of a charge, by which a hold says that the charge ended it.
const CHARGED: &str = "channel-label-purchased";
const NOT_BOUGHT: &str = "label-purchase-failed";
const EXPIRED: &str = "expired";

/// How long a purchase keeps its hold (`LABEL_HOLD_TTL_MS`).
const HOLDS_FOR: i64 = 24 * 60 * 60 * 1_000;
/// A hold with less time left could be returned while its label is bought
/// (`LABEL_HOLD_MIN_LEFT_MS`).
const LEAST_LEFT: i64 = 60 * 60 * 1_000;

/// Why a confirmation cannot be used.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unread {
    /// It is not there, or is not what the incumbent writes.
    Unreadable,
    /// Its parts do not add up (`IncompletePostageConfirmationError`).
    Incomplete,
}

/// A package of a confirmation, as far as finishing its purchase reads it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Package {
    /// The package's first order, which names its purchase.
    pub record: String,
    pub tenant: String,
    /// Every order in the package as its channel names it.
    pub orders: Vec<String>,
    pub cents: i64,
    pub currency: String,
    /// A letter's barcode is no tracking number.
    pub is_parcel: bool,
}

/// A whole confirmation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confirmation {
    pub batch: String,
    pub packages: Vec<Package>,
    /// It is of another label for an order that has one.
    pub is_another: bool,
}

impl Confirmation {
    /// Of a stream's events, in order (`readConfirmation`), and which of them is the one
    /// that says who confirmed it.
    pub fn read(events: &[(String, Value)]) -> Result<(usize, Self), Unread> {
        let first = events
            .iter()
            .position(|(kind, _)| matches!(kind.as_str(), CONFIRMED | IN_PARTS | ANOTHER))
            .ok_or(Unread::Unreadable)?;
        let (kind, head) = &events[first];
        let batch = head.get("batch").ok_or(Unread::Unreadable)?;
        let named = batch.as_str().ok_or(Unread::Unreadable)?;
        let parts = events.iter().filter(|(kind, _)| kind == PART);
        let mut rest: Vec<_> = parts
            .map(|(_, part)| part)
            .filter(|part| part.get("batch") == Some(batch))
            .collect();
        rest.sort_by_key(|part| part.get("part").and_then(Value::as_i64));
        let announced = head.get("parts");
        let count = if kind == IN_PARTS {
            announced.and_then(Value::as_u64)
        } else {
            announced.is_none().then_some(1)
        };
        let whole = count == Some(rest.len() as u64 + 1)
            && (1..).zip(&rest).all(|(at, part)| {
                let of: i64 = at;
                part.get("part").and_then(Value::as_i64) == Some(of)
            });
        if !whole {
            return Err(Unread::Incomplete);
        }
        let packages = std::iter::once(head).chain(rest).map(|part| {
            let packages = part.get("packages").and_then(Value::as_array);
            packages.ok_or(Unread::Unreadable)
        });
        let packages: Vec<&Vec<Value>> = packages.collect::<Result<_, _>>()?;
        let packages = packages.into_iter().flatten();
        let packages = packages.map(|own| Package::read(own).ok_or(Unread::Unreadable));
        let packages = packages.collect::<Result<_, _>>()?;
        let is_another = head.get("another").is_some_and(|own| !own.is_null());
        let confirmation = Self {
            batch: named.to_owned(),
            packages,
            is_another,
        };
        Ok((first, confirmation))
    }
}

impl Package {
    /// `normalizedBatch`: an older package has its orders in `orders`, or only its own.
    fn read(of: &Value) -> Option<Self> {
        let named = |of: &Value| text(of, "externalOrderReference");
        let mut orders = vec![named(of)?];
        let list = |field| of.get(field).and_then(Value::as_array);
        if let Some(others) = list("others") {
            for order in others {
                orders.push(named(order)?);
            }
        } else if let Some(own) = list("orders").filter(|own| !own.is_empty()) {
            orders = own.iter().map(named).collect::<Option<_>>()?;
        }
        Some(Self {
            record: text(of, "recordId")?,
            tenant: text(of, "tenantId")?,
            orders,
            cents: of.get("amountCents")?.as_i64()?,
            currency: text(of, "currency")?,
            is_parcel: of.get("mailpiece")?.as_str()? == "parcel",
        })
    }

    /// `returnLabelPackage`: a return label's purchase keeps what finishing it needs.
    pub fn of_return(request: &Value, tenant: &str) -> Option<Self> {
        Some(Self {
            record: text(request, "recordId")?,
            tenant: tenant.to_owned(),
            orders: vec![text(request, "externalOrderReference")?],
            cents: request.get("amountCents")?.as_i64()?,
            currency: text(request, "currency")?,
            is_parcel: true,
        })
    }
}

/// A label that was bought, as its purchase stores it (`BoughtPostageLabel`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Label {
    /// A test label costs nothing.
    pub is_test: bool,
    pub cents: Option<i64>,
    pub currency: Option<String>,
    pub at: String,
}

impl Label {
    pub fn read(of: &Value) -> Option<Self> {
        let given = |field| of.get(field).filter(|own| !own.is_null());
        Some(Self {
            is_test: of.get("providerMode")?.as_str()? == "test",
            cents: match given("postageAmountCents") {
                Some(cents) => Some(cents.as_i64()?),
                None => None,
            },
            currency: match given("postageCurrency") {
                Some(_) => Some(text(of, "postageCurrency")?),
                None => None,
            },
            at: text(of, "purchasedAt")?,
        })
    }

    /// What it cost, or the price that was confirmed where it does not say.
    fn price(&self, package: &Package) -> i64 {
        self.cents.unwrap_or(package.cents)
    }
}

/// A purchase's hold and its charge in the seller's wallet.
pub struct Funds<'a> {
    pub seller: &'a str,
    pub operation: &'a str,
    pub package: &'a Package,
}

/// Whether the whole price of a label is held for its purchase.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reserved {
    Held,
    Insufficient,
    /// Its money was returned or charged before, so it is never held again.
    Unavailable,
}

fn millis(at: &str) -> Result<i64, Stop> {
    match time::parse(at) {
        Parsed::Ms(ms) => Ok(ms),
        _ => Err(Stop::Time),
    }
}

impl Funds<'_> {
    /// `reserve`: holds the whole price. A hold that expired, or is about to, gives way to a new
    /// one, so a label is only ever bought on money that stays held while it is bought. There can
    /// be events to store whatever it comes to. `rule` is for `Wallet::fundings`: money added by
    /// card that waits is not there for a label.
    pub fn reserve(
        &self,
        wallet: &Wallet,
        at: &str,
        rule: &Rule,
    ) -> Result<(Vec<Event>, Reserved), Stop> {
        if !self.package.currency.trim().eq_ignore_ascii_case("usd") {
            return Err(Stop::Poison);
        }
        let (id, now) = (hold(self.operation), millis(at)?);
        let mut wallet = wallet.clone();
        let mut events = Vec::new();
        let active = wallet.placed(&id).into_iter().find(|hold| hold.is_active);
        let ending = match active.and_then(|hold| Some((hold.id, hold.expires?))) {
            Some((own, expires)) if millis(expires)? < now + LEAST_LEFT => Some(own.to_owned()),
            _ => None,
        };
        if let Some(ending) = ending {
            let released = wallet.release(&ending, EXPIRED, Some(&json!(at)))?;
            wallet.record(&released)?;
            events.extend(released);
        }
        let holds = wallet.placed(&id);
        let active = holds.iter().find(|hold| hold.is_active);
        let is_over = || holds.iter().any(|hold| hold.ended != Some(EXPIRED));
        if wallet.has(&charge(self.operation)) || active.is_none() && is_over() {
            return Ok((events, Reserved::Unavailable));
        }
        let place = match active {
            Some(hold) => hold.id.to_owned(),
            None if holds.is_empty() => id.clone(),
            None => format!("{id}_{}", holds.len()),
        };
        let opened = wallet.open(self.seller, Some(&json!(at)))?;
        wallet.record(&opened)?;
        events.extend(opened);
        let until = time::iso(now + HOLDS_FOR).ok_or(Stop::Time)?;
        let placed = wallet.place_whole(&place, self.package.cents, at, &until, rule)?;
        wallet.record(&placed)?;
        events.extend(placed);
        let holds = wallet.placed(&id);
        let reserved = match holds.iter().find(|hold| hold.id == place) {
            None => Reserved::Insufficient,
            Some(hold) if hold.is_active => Reserved::Held,
            Some(_) => Reserved::Unavailable,
        };
        Ok((events, reserved))
    }

    /// The fundings that charging a label asks about: none while its hold covers the price.
    pub fn fundings(&self, wallet: &Wallet, label: &Label) -> Result<Vec<Funding>, Stop> {
        if label.is_test || wallet.has(&charge(self.operation)) {
            return Ok(Vec::new());
        }
        let (active, _) = wallet.active_hold(&hold(self.operation), CHARGED);
        wallet.fundings_past(active.as_deref(), label.price(self.package))
    }

    /// `settle`: charges the label once, with what its hold reserved, and says whether no
    /// hold was left to end. A test label's hold is only returned. `rule` is for `fundings`.
    pub fn settle(
        &self,
        wallet: &Wallet,
        label: &Label,
        at: &str,
        rule: &Rule,
    ) -> Result<(Vec<Event>, bool), Stop> {
        if label.is_test {
            return Ok((self.release(wallet, at)?, false));
        }
        let id = hold(self.operation);
        let (active, charged) = wallet.active_hold(&id, CHARGED);
        let unheld = active.is_none() && !charged;
        let currency = label.currency.as_ref().unwrap_or(&self.package.currency);
        if !currency.trim().eq_ignore_ascii_case("usd") {
            return Err(Stop::Poison);
        }
        let at = json!(at);
        let mut wallet = wallet.clone();
        let mut events = wallet.open(self.seller, Some(&at))?;
        wallet.record(&events)?;
        events.extend(wallet.charge(&Charge {
            account: self.seller.to_owned(),
            hold: active.unwrap_or(id),
            entry: charge(self.operation),
            cents: label.price(self.package),
            reason: CHARGED,
            description: format!(
                "Shipping label for order {}",
                self.package.orders.join(", ")
            ),
            at: Some(&at),
            rule,
        })?);
        Ok((events, unheld))
    }

    pub fn release(&self, wallet: &Wallet, at: &str) -> Result<Vec<Event>, Stop> {
        release(self.operation, wallet, at)
    }
}

fn hold(operation: &str) -> String {
    format!("hold_channel_label_{operation}")
}

fn charge(operation: &str) -> String {
    format!("led_channel_label_{operation}")
}

/// `release`: returns the hold of a purchase that will not be charged. Most never held
/// anything, and the seller may not have a wallet yet.
pub fn release(operation: &str, wallet: &Wallet, at: &str) -> Result<Vec<Event>, Stop> {
    match wallet.active_hold(&hold(operation), CHARGED).0 {
        Some(hold) => wallet.release(&hold, NOT_BOUGHT, Some(&json!(at))),
        None => Ok(Vec::new()),
    }
}

/// What the void of a label that is given back asks for (`giveBackUninsured`).
pub fn void_request(
    batch: Option<&str>,
    purchase: &str,
    shipment: &str,
    package: &Package,
    (tenant, user): (&str, &str),
) -> Value {
    json!({
        "batch": batch,
        "purchaseOperationId": purchase,
        "providerShipmentId": shipment,
        // The package's other orders are let go when its purchase closes, as when nothing was
        // bought.
        "recordIds": [package.record],
        "orderReferences": package.orders,
        "requestedBy": { "tenantId": tenant, "userId": user },
    })
}

/// The orders a stored request names, which only a request that is one has.
pub fn requested_by(request: &Value) -> Option<(String, String)> {
    let by = request.get("requestedBy")?;
    Some((text(by, "tenantId")?, text(by, "userId")?))
}
