//! Buys the labels of a batch as its seller reviewed it: `buy` of `postage.ts`, with `work` and `buyOne`. A
//! label is asked for once, on one shipment of the carrier, and only after its purchase says so. What came
//! of asking and is not known is left to the reconciliation. An address is never in an event, an error or a
//! log.

use crate::{
    batches::{
        CONFIRMED, CONFIRMED_ANOTHER, CONFIRMED_IN_PARTS, CONFIRMED_PART, PREFIX, batch_id,
        label_key,
    },
    channel_labels::{Another, BUYS, First, Purchase, TAKEN},
    label_operations::{Claim, Moved, provider_key},
    label_orders::{Order, known},
    label_plan::{LETTER_OUNCES, Plan, Unplanned, address_key, is_truthy, letter_limit},
    label_review::{Asked, Carrier, Review, basis},
    pick_queue::is_hex,
    postage::{Batch, Package, Postage, stale},
    preferences::Preferences,
    review_words::{REVIEW_AGAIN, REVIEW_CHANGED, SELECT_FEWER, TOO_MANY},
    ship_to::{ShipTo, refused},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce, rows::unread};
use chase_sets_easypost::{Declined, Missed, Order as Parcel, Reviewed, Sold};
use chase_sets_event_store::{Append, Expected, NewEvent, StoreError, append_all, append_at, now};
use chase_sets_fulfillment_postage_operation_runner::{
    carrier::on_shipment,
    operation::{
        AMBIGUOUS, APPLIED, FAILED, INVOKING, Move, NOT_PURCHASED, RESERVED, SUCCEEDED, UNINSURED,
        UNKNOWN,
    },
    purchase::{self, Funds, Reserved, void_request},
};
use chase_sets_projection_runner::js;
use futures_util::{StreamExt, stream};
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{Duration, Instant},
};

/// `budgetMs`: no purchase starts later than this in one request.
const BUDGET: Duration = Duration::from_secs(8);
/// How many packages are bought at once.
const AT_ONCE: usize = 4;
/// How many of the packages still to be bought are looked at before one is, for an order whose address only
/// its channel has. It is more than are bought in one request.
const SOUGHT: usize = 40;
/// How long it is tried to store a label that was bought.
const STORES: Duration = Duration::from_secs(20);

/// `legacyConfirmationOrders`: the most orders of a confirmation that is one event.
const ORDERS_AT_ONCE: usize = 100;
/// `maxPayloadBytes`
const MOST_BYTES: usize = 60 * 1_024;
/// `maxConfirmationParts`
const MOST_PARTS: usize = 16;

const EXPIRED: &str = "review-expired";
const UNAVAILABLE: &str = "order-unavailable";
const CHANGED: &str = "order-changed";
const UNCOVERED: &str = "funding-insufficient";
const UNFUNDED: &str = "funding-unavailable";
const NOT_LIVE: &str = "test-only";
const NO_SERVICE: &str = "service-unavailable";
const DEARER: &str = "rate-changed";

/// Why each purchase is closed here that bought nothing.
#[cfg(test)]
pub const CLOSED: [&str; 10] = [
    EXPIRED,
    UNAVAILABLE,
    CHANGED,
    UNCOVERED,
    UNFUNDED,
    NOT_LIVE,
    NO_SERVICE,
    DEARER,
    TAKEN,
    NOT_PURCHASED,
];

fn why(declined: Declined) -> &'static str {
    match declined {
        Declined::Mode => NOT_LIVE,
        Declined::Service => NO_SERVICE,
        Declined::Price => DEARER,
    }
}

/// The lists of a confirmation, in the order its parts hold them.
const LISTS: [&str; 3] = ["recordIds", "separate", "packages"];

fn bytes(value: &Value) -> usize {
    js::stringify(value).len()
}

/// `storedPackage`: its first order is the package's own, so only the others are named.
fn stored(mut package: Value) -> Value {
    let orders = package.as_object_mut().and_then(|it| it.remove("orders"));
    if let Some(Value::Array(mut orders)) = orders
        && orders.len() > 1
    {
        package["others"] = orders.split_off(1).into();
    }
    package
}

/// `confirmationEvents`: what records that its seller confirmed a review. One that is too long for an event
/// is recorded in parts, all at once. None where it is too long for that as well.
fn confirmation(
    review: Review,
    (batch, attempt, digest): (&str, &str, &str),
    records: &[String],
) -> Option<Vec<NewEvent>> {
    let event = |kind: &'static str, payload: Value| NewEvent {
        kind,
        payload,
        metadata: Value::Null,
    };
    let told = &review.told;
    let mut head = json!({
        "batch": batch,
        "attempt": attempt,
        "digest": digest,
        "totalCents": told["totalCents"],
        "currency": told["currency"],
        "covered": review.covered,
    });
    if let Some(preferences) = review.preferences {
        head["preferences"] = preferences.told();
    }
    let is_another = review.another.is_some();
    if let Some(another) = review.another {
        head["another"] = another;
    }
    let packages = review.frozen.into_iter().map(stored);
    let lists: [Vec<Value>; 3] = [
        records.iter().map(|id| json!(id)).collect(),
        told["separate"].as_array().cloned().unwrap_or_default(),
        packages.collect(),
    ];
    let with = |mut head: Value, lists: [Vec<Value>; 3]| {
        for (name, list) in LISTS.into_iter().zip(lists) {
            head[name] = list.into();
        }
        head
    };
    let whole = with(head.clone(), lists.clone());
    // Another label is one package.
    if is_another {
        return Some(vec![event(CONFIRMED_ANOTHER, whole)]);
    }
    if records.len() <= ORDERS_AT_ONCE && bytes(&whole) <= MOST_BYTES {
        return Some(vec![event(CONFIRMED, whole)]);
    }
    let begins = |at: usize, number: usize| {
        let (mut begins, name) = if at == 0 {
            (head.clone(), "parts")
        } else {
            (json!({ "batch": batch }), "part")
        };
        begins[name] = number.into();
        begins
    };
    let empty = |at: usize| bytes(&with(begins(at, MOST_PARTS), Default::default()));
    let mut parts: Vec<[Vec<Value>; 3]> = vec![Default::default()];
    let mut size = empty(0);
    for (list, items) in lists.into_iter().enumerate() {
        for item in items {
            let more = bytes(&item) + 1;
            if size + more > MOST_BYTES {
                size = empty(parts.len());
                parts.push(Default::default());
                if size + more > MOST_BYTES {
                    return None;
                }
            }
            parts.last_mut()?[list].push(item);
            size += more;
        }
    }
    let count = parts.len();
    if count > MOST_PARTS {
        return None;
    }
    let parts = parts.into_iter().enumerate().map(|(at, lists)| {
        let (kind, number) = if at == 0 {
            (CONFIRMED_IN_PARTS, count)
        } else {
            (CONFIRMED_PART, at)
        };
        event(kind, with(begins(at, number), lists))
    });
    Some(parts.collect())
}

/// `storedRequest`: what decides the price of a label, without the addresses.
fn request(another: Option<&Value>, name: &str, package: &Package, plan: &Plan) -> Value {
    let mut told = Map::new();
    let mut says = |name: &str, value: &Value| {
        told.insert(name.to_owned(), value.clone());
    };
    if let Some(another) = another {
        says("another", &another["reason"]);
        if is_truthy(&another["replaces"]) {
            says("replaces", &another["replaces"]);
        }
    }
    let of = |name: &str| package.stored.get(name).unwrap_or(&Value::Null);
    if is_truthy(of("packageId")) {
        says("packageId", of("packageId"));
    }
    says("batch", &json!(name));
    says("subjectKind", &json!("channel-fulfillment-record"));
    says("subjectId", &json!(package.record));
    let orders = package.orders.iter().map(|(record, _)| json!(record));
    says("orders", &orders.collect());
    says("serviceLevel", of("service"));
    says("amountCents", of("amountCents"));
    says("currency", of("currency"));
    for name in ["deliveryConfirmation", "insuranceAmount", "labelSize"] {
        says(name, &plan.request[name]);
    }
    says("package", &plan.request["package"]);
    told.into()
}

/// A package's label as its orders stand now: `current`.
pub enum Current {
    /// With the correction each of its orders was read with.
    Buys(Box<Plan>, Vec<(String, String)>),
    /// Why it cannot be bought as it was reviewed.
    Not(&'static str),
    /// It cannot be told now, so the package keeps waiting.
    Unknown,
}

/// What came of getting a purchase ready to ask for its label.
enum Next {
    /// It is asked for on this shipment of the carrier.
    Asks(String),
    Closes(String),
    /// Nothing new starts any more, so a later request goes on with it.
    Waits,
    /// Another request has it.
    Lost,
}

impl Next {
    fn closes(why: &str) -> Self {
        Self::Closes(why.to_owned())
    }
}

/// The purchases of a batch in one request of its seller.
pub struct Buying<'a> {
    pub postage: &'a Postage<'a>,
    pub carrier: &'a Carrier<'a>,
    batch: &'a Batch,
    name: &'a str,
    /// What its packages were reviewed with.
    preferences: Option<Preferences>,
    /// The first thing that could not be read or stored. What is recorded is then not known for certain, so
    /// nothing new starts in this request.
    wrong: OnceLock<Failed>,
}

impl<'a> Buying<'a> {
    pub fn of(
        postage: &'a Postage<'a>,
        carrier: &'a Carrier<'a>,
        batch: &'a Batch,
    ) -> Result<Self, Failed> {
        let preferences = match batch.of("preferences") {
            Value::Null => None,
            stored => Some(Preferences::stored(stored).ok_or_else(unread)?),
        };
        Ok(Self {
            postage,
            carrier,
            batch,
            name: batch.named("batch")?,
            preferences,
            wrong: OnceLock::new(),
        })
    }

    fn is_halted(&self) -> bool {
        self.wrong.get().is_some()
    }

    async fn shift(
        &self,
        claim: &Claim,
        package: &Package,
        from: &str,
        to: &Move<'_>,
    ) -> Result<Moved, Failed> {
        let mut session = self.postage.db.session().await?;
        Ok(claim.shift(&mut session, &package.tenant, from, to).await?)
    }

    /// Hands a purchase back as it is, for a later request. What the wallet holds for it stays with it.
    pub async fn lets_go(&self, claim: &Claim, package: &Package) {
        let released = async {
            let mut session = self.postage.db.session().await?;
            claim.release(&mut session, &package.tenant).await
        };
        if let Err(error) = released.await {
            // It lapses.
            tracing::warn!(operation = %claim.id, %error, "A purchase could not be handed back.");
        }
    }

    pub async fn close(
        &self,
        claim: &Claim,
        package: &Package,
        from: &str,
        why: &str,
    ) -> Result<(), Failed> {
        let labels = &self.postage.labels;
        labels
            .close_unbought(claim, &package.tenant, from, why)
            .await
            .map(|_| ())
    }

    /// What the seller's wallet pays for.
    pub fn paid_for(&self, package: &Package) -> Result<purchase::Package, Failed> {
        let of = |name: &str| package.stored.get(name).and_then(Value::as_str);
        let orders = package.orders.iter();
        Ok(purchase::Package {
            record: package.record.clone(),
            tenant: package.tenant.clone(),
            orders: orders.map(|(_, reference)| reference.clone()).collect(),
            cents: package.cents,
            currency: of("currency").ok_or_else(unread)?.to_owned(),
            is_parcel: of("mailpiece") == Some("parcel"),
        })
    }

    pub fn funds<'f>(&'f self, claim: &'f Claim, package: &'f purchase::Package) -> Funds<'f> {
        Funds {
            seller: self.postage.seller(),
            operation: &claim.id,
            package,
        }
    }

    /// `current`: any change to an order since its seller confirmed voids that for its package, a corrected
    /// address too, since a label is bought only with the addresses reviewed.
    pub async fn current(&self, package: &Package, orders: Vec<Order>) -> Result<Current, Failed> {
        let mut orders: HashMap<String, Order> = orders
            .into_iter()
            .map(|order| (order.id().to_owned(), order))
            .collect();
        let own = package.orders.iter();
        let own: Option<Vec<Order>> = own.map(|(record, _)| orders.remove(record)).collect();
        let is_free = |orders: &Vec<Order>| !orders.iter().any(|order| order.is_labeled);
        let Some(orders) = own.filter(is_free) else {
            return Ok(Current::Not(UNAVAILABLE));
        };
        let mut versions = orders.iter().zip(&package.versions);
        if versions.any(|(order, version)| Some(order.version) != *version) {
            return Ok(Current::Not(CHANGED));
        }
        let now = known(self.postage.addressed(&orders).await, "addresses").flatten();
        let Some(now) = now else {
            return Ok(Current::Unknown);
        };
        let places = orders.iter().map(|order| now.places.get(order.id()));
        let places = places.collect::<Option<Vec<_>>>().ok_or_else(unread)?;
        if places.iter().any(|place| place.is_on_hold) {
            return Ok(Current::Not(UNAVAILABLE));
        }
        if now.origins.is_none() {
            return Ok(Current::Unknown);
        }
        // Its seller has not chosen the address that would be used now.
        if places
            .iter()
            .any(|place| place.is_changed || place.is_lapsed)
        {
            return Ok(Current::Not(CHANGED));
        }
        if places.iter().any(|place| !is_truthy(&place.address)) {
            return Ok(Current::Unknown);
        }
        let records = orders.iter().zip(&places);
        let records = records.map(|(order, place)| now.order(order, place.address.clone()));
        let records: Vec<Value> = records.collect();
        // Its label has one address, so every order in it still has to ship there.
        let mut addresses = records.iter().map(address_key);
        let first = addresses.next();
        if addresses.any(|address| Some(&address) != first.as_ref()) {
            return Ok(Current::Not(CHANGED));
        }
        let plans = self.postage.plans(&orders, &now).await;
        let stored = Value::from(package.stored.clone());
        let letter_ounces = if is_truthy(&stored["weighed"]) {
            match &plans.policy {
                Some(policy) => letter_limit(policy),
                None => return Ok(Current::Unknown),
            }
        } else {
            LETTER_OUNCES
        };
        let records: Vec<&Value> = records.iter().collect();
        let preferences = self.preferences.as_ref();
        let mut plan = match plans.reviewed(&stored, &records, preferences, letter_ounces) {
            Ok(plan) => plan,
            Err(Unplanned::Unavailable) => return Ok(Current::Unknown),
            Err(Unplanned::Excluded(_)) => return Ok(Current::Not(CHANGED)),
        };
        let another = self.batch.another();
        // A box more was reviewed with no insurance, and is bought with none.
        if another.is_some_and(|another| another["reason"] == "second-box") {
            plan = plan.without_insurance();
        }
        // It is bought with exactly the addresses, parcel and service reviewed. One that was confirmed before
        // these were kept starts nothing new.
        let is_same = stored["service"] == plan.service && stored["inputs"] == plan.inputs();
        if !is_same {
            return Ok(Current::Not(CHANGED));
        }
        let stamps = orders.iter().zip(&places);
        let stamps = stamps.filter_map(|(order, place)| {
            let stamp = place.stamp.clone()?;
            Some((order.id().to_owned(), stamp))
        });
        Ok(Current::Buys(Box::new(plan), stamps.collect()))
    }

    /// Records the purchase of a package, or finds the one there is.
    async fn reserve(&self, package: &Package, plan: Option<&Value>) -> Result<Purchase, Failed> {
        let labels = &self.postage.labels;
        let (record, tenant) = (package.record.as_str(), package.tenant.as_str());
        if let Some(intent) = self.batch.another() {
            let another = Another {
                batch: self.name,
                record,
                tenant,
                intent,
                inputs: package.stored.get("inputs").unwrap_or(&Value::Null),
                plan,
            };
            return labels.reserve(&another).await;
        }
        let unplanned = json!({ "batch": self.name, "subjectId": record });
        let first = First {
            batch: self.name,
            record,
            tenant,
            request: plan.unwrap_or(&unplanned),
        };
        labels.reserve_first(&first).await
    }

    /// `buyOne`, for a package whose label is not bought and not being bought.
    async fn package(&self, package: &Package, own: Option<&Purchase>) -> Result<(), Failed> {
        let labels = &self.postage.labels;
        if let Some(purchase) = own {
            if purchase.is(SUCCEEDED) {
                return self.finish(package, purchase).await;
            }
            // It began to close, which needs nothing of its orders.
            if let Some(why) = &purchase.why {
                return labels.close_unstarted(purchase, why).await;
            }
        }
        if self.batch.is_too_old()? {
            // One that nobody recorded has nothing to close, and is in no other purchase's way.
            return match own {
                Some(purchase) => labels.close_unstarted(purchase, EXPIRED).await,
                None => Ok(()),
            };
        }
        // Whether its orders are still to be shipped is asked right before each purchase.
        let records: Vec<&str> = package.orders.iter().map(|(id, _)| id.as_str()).collect();
        let orders = known(self.postage.ready_orders(&records).await, "orders");
        let Some(orders) = orders else {
            return Ok(());
        };
        let current = self.current(package, orders).await?;
        if matches!(current, Current::Unknown) || self.is_halted() {
            return Ok(());
        }
        let purchase = match own {
            Some(purchase) => purchase.clone(),
            None => {
                let another = self.batch.another();
                let plan = match &current {
                    Current::Buys(plan, _) => Some(request(another, self.name, package, plan)),
                    _ => None,
                };
                let purchase = self.reserve(package, plan.as_ref()).await?;
                if purchase.is(SUCCEEDED) {
                    return self.finish(package, &purchase).await;
                }
                if !purchase.is(RESERVED) || self.is_halted() {
                    return Ok(());
                }
                purchase
            }
        };
        let Some(claim) = labels.claim(&purchase, BUYS).await? else {
            return Ok(());
        };
        match self.prepare(package, &purchase, &claim, &current).await {
            Ok(Next::Asks(shipment)) => match &current {
                Current::Buys(plan, _) => self.ask(package, &claim, plan, &shipment).await,
                _ => Err(unread()),
            },
            Ok(Next::Closes(why)) => self.close(&claim, package, RESERVED, &why).await,
            Ok(Next::Lost) => Ok(()),
            Ok(Next::Waits) => {
                self.lets_go(&claim, package).await;
                Ok(())
            }
            // Nothing was asked for yet.
            Err(why) => {
                self.lets_go(&claim, package).await;
                Err(why)
            }
        }
    }

    /// Everything that has to be so before a label is asked for, from the moment this request has its
    /// purchase. Until then nothing it does buys anything.
    async fn prepare(
        &self,
        package: &Package,
        purchase: &Purchase,
        claim: &Claim,
        current: &Current,
    ) -> Result<Next, Failed> {
        let (labels, tenant) = (&self.postage.labels, package.tenant.as_str());
        // Whoever had it before may have begun to close it, or made its shipment.
        let Some(purchase) = labels.again(purchase).await? else {
            return Ok(Next::Lost);
        };
        if let Some(why) = &purchase.why {
            return Ok(Next::closes(why));
        }
        // A drop that came after the price grew too old found nothing to drop, and said so.
        if self.batch.is_too_old()? {
            return Ok(Next::closes(EXPIRED));
        }
        let (plan, stamps) = match current {
            Current::Buys(plan, stamps) => (plan, stamps),
            Current::Not(why) => return Ok(Next::closes(why)),
            Current::Unknown => return Ok(Next::Waits),
        };
        let another = self.batch.another();
        // One that was recorded only to be dropped is never bought.
        if another.is_some() && !purchase.is_planned {
            return Ok(Next::closes(CHANGED));
        }
        // While this purchase stands, no other label can be bought for any order of its package.
        for (record, _) in package.orders.iter().skip(1) {
            if self.is_halted() {
                return Ok(Next::Waits);
            }
            let request = json!({
                "batch": self.name,
                "subjectId": record,
                "combinedInto": package.record,
            });
            let first = First {
                batch: self.name,
                record,
                tenant,
                request: &request,
            };
            let place = labels.reserve_first(&first).await?;
            if place.why.as_deref() == Some(TAKEN) {
                return Ok(Next::closes(TAKEN));
            }
            if !place.is(RESERVED) {
                return Ok(Next::closes(UNAVAILABLE));
            }
        }
        // Its orders are read again now that this purchase has them all, so that two purchases always see
        // each other.
        if let Some(another) = another {
            let standing = labels.standing(&package.record, Some(&claim.id)).await?;
            if another["basis"] != basis(&standing.ids) || standing.hinders.is_some() {
                return Ok(Next::closes(CHANGED));
            }
            // The label it replaces must still be there to replace. From the record of this purchase on, that
            // one cannot be marked shipped.
            if let Some(replaced) = another["replaces"].as_str()
                && !labels.stands_unshipped(tenant, replaced).await?
            {
                return Ok(Next::closes(CHANGED));
            }
        } else {
            let records: Vec<&str> = package.orders.iter().map(|(id, _)| id.as_str()).collect();
            let is_held = labels.is_held_beside(&records, &claim.id, self.name, &package.record);
            if is_held.await? {
                return Ok(Next::closes(TAKEN));
            }
        }
        if self.is_halted() {
            return Ok(Next::Waits);
        }
        // An address may have been corrected since it was read. From here on it cannot be, because this
        // purchase has the order.
        let ship_to = ShipTo {
            sources: self.postage.sources,
            labels: *labels,
        };
        let stamps = stamps
            .iter()
            .map(|(record, stamp)| (record.as_str(), stamp.as_str()));
        if !ship_to.are_unchanged(stamps.collect()).await? {
            return Ok(Next::closes(CHANGED));
        }
        if self.is_halted() {
            return Ok(Next::Waits);
        }
        let paid = self.paid_for(package)?;
        match labels.hold(&self.funds(claim, &paid)).await {
            Ok(Reserved::Held) => {}
            Ok(Reserved::Insufficient) => return Ok(Next::closes(UNCOVERED)),
            Ok(Reserved::Unavailable) => return Ok(Next::closes(UNFUNDED)),
            Err(error) => {
                tracing::warn!(operation = %claim.id, %error, "A label's price could not be held.");
                return Ok(Next::closes(UNFUNDED));
            }
        }
        // The wallet may have answered after the claim was over. A purchase that closed meanwhile returned
        // what was not held yet, so this is returned here, or it would stay held for nothing.
        let same = Move::to(RESERVED);
        if self.shift(claim, package, RESERVED, &same).await? != Moved::Now {
            let after = labels.again(&purchase).await?;
            let is_closed = after.is_some_and(|after| {
                after.why.is_some() && (after.is(RESERVED) || after.is(FAILED))
            });
            if is_closed {
                labels.release(&claim.id).await?;
            }
            return Ok(Next::Lost);
        }
        if self.is_halted() {
            return Ok(Next::Waits);
        }
        // Every request for this package buys this one shipment and never makes another.
        if let Some(shipment) = purchase.shipment {
            return Ok(Next::Asks(shipment));
        }
        let shipment = match self.shipment(package, plan).await {
            Ok(shipment) => shipment,
            Err(why) => return Ok(Next::closes(why)),
        };
        let recorded = Move {
            ids: [Some(&shipment), None, None],
            ..Move::to(RESERVED)
        };
        if self.shift(claim, package, RESERVED, &recorded).await? != Moved::Now {
            return Ok(Next::Lost);
        }
        Ok(if self.is_halted() {
            Next::Waits
        } else {
            Next::Asks(shipment)
        })
    }

    /// Whether labels of this account are sold here: a real one costs money.
    pub fn is_sold(&self) -> bool {
        self.carrier.is_live || self.postage.labels.mode != "production"
    }

    /// Makes the shipment a label is bought for, or says why there is none. It buys nothing, so where it
    /// fails nothing was bought.
    async fn shipment(&self, package: &Package, plan: &Plan) -> Result<String, &'static str> {
        if !self.is_sold() {
            return Err(NOT_LIVE);
        }
        let key = provider_key(&label_key(self.name, &package.record));
        let parcel = Parcel::read(&key, &plan.request).ok_or(NOT_PURCHASED)?;
        let made = self.carrier.easypost.create(&parcel).await;
        made.map_err(|missed| match missed {
            Missed::Declined(declined) => why(declined),
            Missed::Uninsured(_) | Missed::Unknown(_) => NOT_PURCHASED,
        })
    }

    /// Asks the carrier for the label, once. From here on the claim is kept while the purchase may say that
    /// the label is being asked for: the reconciliation finds such a one when its claim has lapsed, and
    /// never when it has none.
    async fn ask(
        &self,
        package: &Package,
        claim: &Claim,
        plan: &Plan,
        shipment: &str,
    ) -> Result<(), Failed> {
        let invoking = Move {
            invoked: Some(true),
            ..Move::to(INVOKING)
        };
        if self.shift(claim, package, RESERVED, &invoking).await? != Moved::Now {
            return Ok(());
        }
        if self.is_halted() {
            let back = Move {
                invoked: Some(false),
                ..Move::to(RESERVED)
            };
            if self.shift(claim, package, INVOKING, &back).await? == Moved::Now {
                self.lets_go(claim, package).await;
            }
            return Ok(());
        }
        let currency = package.stored.get("currency").and_then(Value::as_str);
        let reviewed = Reviewed {
            shipment,
            service: plan.service,
            insurance: plan.request["insuranceAmount"].as_str(),
            cents: package.cents,
            currency: currency.unwrap_or_default(),
            is_sold: self.is_sold(),
        };
        match self.carrier.easypost.buy_reviewed(&reviewed).await {
            Ok(sold) => self.bought(package, claim, INVOKING, &sold).await,
            Err(Missed::Uninsured(sold)) => {
                let label = [&sold.shipment_id, &sold.label_id];
                self.give_back(package, claim, INVOKING, label).await
            }
            // This is the first time it is asked for, so nothing was bought.
            Err(Missed::Declined(declined)) => {
                let labels = &self.postage.labels;
                labels
                    .close_refused(claim, &package.tenant, why(declined))
                    .await
                    .map(|_| ())
            }
            Err(Missed::Unknown(error)) => {
                let error = error.code();
                tracing::warn!(operation = %claim.id, error, "What came of buying a label is not known.");
                let unknown = Move {
                    invoked: Some(true),
                    why: Some(UNKNOWN),
                    ..Move::to(AMBIGUOUS)
                };
                // Its seller can have it checked at once.
                if self.shift(claim, package, INVOKING, &unknown).await? == Moved::Now {
                    self.lets_go(claim, package).await;
                }
                Ok(())
            }
        }
    }

    /// `recordBought`: stores a label, and charges it. Where it cannot be stored the reconciliation finds it
    /// on its shipment.
    pub async fn bought(
        &self,
        package: &Package,
        claim: &Claim,
        from: &str,
        sold: &Sold,
    ) -> Result<(), Failed> {
        let paid = self.paid_for(package)?;
        let label = on_shipment(sold, &now());
        let result = js::stringify(&label);
        // A letter's barcode is no tracking number.
        let tracking = sold.tracking.as_deref().filter(|_| paid.is_parcel);
        let recorded = Move {
            invoked: Some(true),
            ids: [
                Some(sold.shipment_id.as_str()),
                Some(sold.label_id.as_str()),
                tracking,
            ],
            result: Some(&result),
            ..Move::to(SUCCEEDED)
        };
        let began = Instant::now();
        let moved = loop {
            match self.shift(claim, package, from, &recorded).await {
                Err(_) if began.elapsed() < STORES => {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
                moved => break moved?,
            }
        };
        if moved == Moved::Lost {
            tracing::warn!(operation = %claim.id, "A label was bought after its claim was over.");
            return Ok(());
        }
        let funds = self.funds(claim, &paid);
        let labels = &self.postage.labels;
        labels.charge(claim, &package.tenant, &funds, &label).await
    }

    /// `giveBackUninsured`: its seller is charged nothing and never gets the label. The carrier is
    /// asked for the refund once nothing is held for it any more.
    pub async fn give_back(
        &self,
        package: &Package,
        claim: &Claim,
        from: &str,
        [shipment, label]: [&String; 2],
    ) -> Result<(), Failed> {
        let paid = self.paid_for(package)?;
        let context = self.postage.labels.context;
        let by = (
            context.tenant_id.as_str(),
            context.performed_by_user_id.as_str(),
        );
        let request = void_request(Some(self.name), &claim.id, shipment, &paid, by);
        let mut session = self.postage.db.session().await?;
        let given = claim
            .give_back_uncharged(&mut session, &package.tenant, from, label, &request)
            .await?;
        drop(session);
        if given != Moved::Now {
            return Ok(());
        }
        // An operator must see when this keeps happening.
        tracing::warn!(
            operation = %claim.id,
            shipment,
            "A label was sold without the insurance asked for."
        );
        let closed = self.close(claim, package, RESERVED, UNINSURED).await;
        let labels = &self.postage.labels;
        labels
            .refund_unused(self.carrier.easypost, package, &claim.id)
            .await;
        closed
    }

    /// `finishBought`: charges a label that an earlier request bought.
    pub async fn finish(&self, package: &Package, purchase: &Purchase) -> Result<(), Failed> {
        let labels = &self.postage.labels;
        if purchase.label.is_null() {
            return Ok(());
        }
        let Some(claim) = labels.claim(purchase, BUYS).await? else {
            return Ok(());
        };
        let paid = self.paid_for(package)?;
        let funds = self.funds(&claim, &paid);
        let (tenant, label) = (&package.tenant, &purchase.label);
        labels.charge(&claim, tenant, &funds, label).await
    }
}

/// The packages a confirmation pays for that are not bought yet, and that nobody waits for the carrier about.
fn pending<'b>(
    batch: &'b Batch,
    purchases: &HashMap<String, Purchase>,
) -> Result<Vec<&'b Package>, Failed> {
    let paid = batch.packages.iter().take(batch.paid()?);
    let is_pending = |package: &&Package| {
        let purchase = purchases.get(&package.record);
        purchase.is_none_or(|purchase| purchase.is(RESERVED) || purchase.is(SUCCEEDED))
    };
    Ok(paid.filter(is_pending).collect())
}

impl Postage<'_> {
    /// Whether the address of an order that is bought next is only with its channel, which only the
    /// TypeScript API asks. It is found out before anything is stored: a request that stored something is not
    /// handed over any more.
    async fn asks_channel(&self, batch: &Batch) -> Result<bool, Failed> {
        if batch.is_too_old()? {
            return Ok(false);
        }
        let purchases = self.purchases(batch).await?;
        let starts = |package: &&Package| {
            let purchase = purchases.get(&package.record);
            purchase.is_none_or(|purchase| purchase.is(RESERVED) && purchase.why.is_none())
        };
        let next = pending(batch, &purchases)?.into_iter().filter(starts);
        let next = next.take(SOUGHT).flat_map(|package| &package.orders);
        let records: Vec<&str> = next.map(|(record, _)| record.as_str()).collect();
        self.is_with_channel(&records).await
    }

    /// Whether the address of any of these orders is only with its channel.
    pub async fn is_with_channel(&self, records: &[&str]) -> Result<bool, Failed> {
        if records.is_empty() {
            return Ok(false);
        }
        // Where they cannot be read now, their packages wait.
        Ok(match known(self.ready_orders(records).await, "orders") {
            Some(orders) => self.market(&orders).await.is_none(),
            None => false,
        })
    }

    /// `work`: buys what it can of a batch within one request.
    async fn work(&self, carrier: &Carrier<'_>, batch: &Batch) -> Result<(), Failed> {
        let began = Instant::now();
        let purchases = self.purchases(batch).await?;
        let pending = pending(batch, &purchases)?;
        if pending.is_empty() {
            return Ok(());
        }
        let buying = Buying::of(self, carrier, batch)?;
        let mut packages = Vec::with_capacity(pending.len());
        for package in pending {
            let (buying, own) = (&buying, purchases.get(&package.record));
            packages.push(async move {
                if buying.is_halted() || began.elapsed() > BUDGET {
                    return;
                }
                if let Err(why) = buying.package(package, own).await {
                    // Only the first one is told.
                    let _ = buying.wrong.set(why);
                }
            });
        }
        let bought = stream::iter(packages).buffer_unordered(AT_ONCE);
        bought.collect::<()>().await;
        match buying.wrong.into_inner() {
            Some(why) => Err(why),
            None => self.follow_packages(batch).await,
        }
    }

    /// `followPackages`: ends the places of the other orders of a package whose purchase was closed.
    pub async fn follow_packages(&self, batch: &Batch) -> Result<(), Failed> {
        let combined = batch.packages.iter();
        let combined = combined.filter(|package| package.orders.len() > 1);
        let combined: Vec<&Package> = combined.collect();
        if combined.is_empty() {
            return Ok(());
        }
        let leads = self.purchases(batch).await?;
        for package in combined {
            let lead = leads.get(&package.record);
            let Some(lead) = lead.filter(|lead| lead.is(FAILED) || lead.is(APPLIED)) else {
                continue;
            };
            let others = package.orders.iter().skip(1);
            let others: Vec<&str> = others.map(|(record, _)| record.as_str()).collect();
            let name = batch.named("batch")?;
            self.labels.follow_lead(name, &others, lead).await?;
        }
        Ok(())
    }

    /// Records a confirmation, unless there is one already.
    async fn confirm(
        &self,
        batch: &str,
        events: &[NewEvent],
        is_another: bool,
    ) -> Result<(), Failed> {
        let append = Append {
            stream: &format!("{PREFIX}{batch}"),
            expected: Expected::Version(0),
            context: self.labels.context,
            events,
        };
        let mut session = self.db.session().await?;
        // The purchase of another label may only start for so long after this.
        let stored = if is_another {
            append_at(&mut session, append, &now()).await.map(|_| ())
        } else {
            append_all(&mut session, &[append]).await.map(|_| ())
        };
        match stored {
            Ok(()) | Err(StoreError::Conflict) => Ok(()),
            Err(why) => Err(why.into()),
        }
    }

    /// `confirmBatch`: reviews a confirmation once more, and records its batch so that its purchases can start.
    /// Tells why not when it cannot be bought as it was shown.
    async fn confirm_review(
        &self,
        carrier: &Carrier<'_>,
        asked: &Asked,
        [name, attempt, digest]: [&str; 3],
    ) -> Result<Option<Answer>, Failed> {
        // It buys at the prices of its review. Those that no longer stand are asked for again, and any change
        // is shown before anything is bought.
        let review = match self.review(carrier, asked, attempt).await {
            Ok(review) => review,
            Err(stop) => return stop.told().map(Some),
        };
        let told = &review.told;
        if !told["quoting"].is_null() || told["digest"] != digest {
            return Ok(Some(changed("rates_changed", review.told)));
        }
        if told["canBuy"] != true {
            return Ok(Some(changed("cannot_buy", review.told)));
        }
        let is_another = review.another.is_some();
        let events = confirmation(review, (name, attempt, digest), &asked.records);
        let Some(events) = events else {
            let (status, code) = (StatusCode::BAD_REQUEST, "too_many");
            return Ok(Some(refused(status, code, TOO_MANY, SELECT_FEWER)));
        };
        self.confirm(name, &events, is_another).await?;
        Ok(None)
    }

    /// `buy`: confirms a review once, and buys what it can. The same confirmation sent again goes on with the
    /// same batch.
    async fn buy(
        &self,
        carrier: &Carrier<'_>,
        asked: &Asked,
        attempt: &str,
        digest: &str,
    ) -> Result<Answer, Failed> {
        let name = batch_id(self.seller(), attempt);
        let mut found = self.batch(attempt).await?;
        let mut is_new = false;
        if found.is_none() {
            // It is not this seller's to go on with any more.
            if self.is_confirmed(&name).await? {
                return Ok(stale());
            }
            let of = [name.as_str(), attempt, digest];
            let why_not = self.confirm_review(carrier, asked, of).await?;
            if why_not.as_ref().is_some_and(Answer::is_relayed) {
                return Ok(Answer::relayed());
            }
            // The same confirmation, sent twice at once, may have been recorded by the other request while this
            // one reviewed it. Its orders are then being bought, which is what the review refused.
            found = self.batch(attempt).await?;
            if found.is_none() {
                return Ok(why_not.unwrap_or_else(stale));
            }
            is_new = why_not.is_none();
        }
        let is_it = |batch: &Batch| batch.is_confirmed_as(digest, &asked.records, asked.another);
        let Some(batch) = found.filter(is_it) else {
            return Ok(stale());
        };
        if !is_new && self.asks_channel(&batch).await? {
            return Ok(Answer::relayed());
        }
        self.work(carrier, &batch).await?;
        Ok(Answer::ok(self.told(&batch, None).await?))
    }
}

/// `failure`, of a review that is not what its seller confirmed, with what it is now.
fn changed(code: &str, preview: Value) -> Answer {
    let mut answer = refused(StatusCode::CONFLICT, code, REVIEW_CHANGED, REVIEW_AGAIN);
    answer.body["preview"] = preview;
    answer
}

/// What a seller confirms: the selection they reviewed, and what names its review.
fn confirmed(fields: &Map<String, Value>) -> Option<(Asked, &str)> {
    let digest = fields.get("digest")?.as_str();
    let digest = digest.filter(|digest| digest.len() == 64 && is_hex(digest))?;
    let asked = Asked::read(fields, &["digest"])?;
    asked.attempt.is_some().then_some((asked, digest))
}

/// Buys the labels of a review for a caller who may. Without an account at the carrier there is no `postage`,
/// and nothing is read.
pub async fn make(
    postage: Option<(&Postage<'_>, Carrier<'_>)>,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some((postage, carrier)) = postage else {
        return Ok(Answer::relayed());
    };
    let asked = body.as_ref().and_then(Value::as_object);
    let Some((asked, digest)) = asked.and_then(confirmed) else {
        let (status, code) = (StatusCode::BAD_REQUEST, "validation_failed");
        return Ok(Answer::refused(status, code, None));
    };
    let attempt = asked.attempt.as_deref().ok_or_else(unread)?;
    postage.buy(&carrier, &asked, attempt, digest).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(n: usize) -> String {
        format!("cfr_{n:064}")
    }

    fn frozen(orders: &[usize]) -> Value {
        let order = |n: &usize| {
            let reference = format!("A-{n}");
            json!({ "recordId": id(*n), "externalOrderReference": reference, "version": 1 })
        };
        json!({
            "recordId": id(orders[0]),
            "externalOrderReference": format!("A-{}", orders[0]),
            "tenantId": "tnt_worker",
            "version": 1,
            "mailpiece": "parcel",
            "service": "Priority",
            "amountCents": 812,
            "currency": "USD",
            "parcelReasons": [],
            "signature": false,
            "orders": orders.iter().map(order).collect::<Vec<_>>(),
            "inputs": "all of it",
            "weightOunces": 3.5,
        })
    }

    fn review(packages: Vec<Value>) -> Review {
        Review {
            told: json!({ "totalCents": 812, "currency": "USD", "separate": [id(1)] }),
            covered: packages.len(),
            frozen: packages,
            ..Review::default()
        }
    }

    fn events(review: Review, records: usize) -> Option<Vec<NewEvent>> {
        let records: Vec<String> = (0..records).map(id).collect();
        confirmation(review, ("cpb_1", "attempt", "digest"), &records)
    }

    #[test]
    fn a_confirmation_that_fits_is_one_event() {
        let whole = events(review(vec![frozen(&[0, 2]), frozen(&[1])]), 3).unwrap();
        let [event] = &whole[..] else {
            panic!("{} events", whole.len())
        };
        assert_eq!(event.kind, CONFIRMED);
        let told = &event.payload;
        for (name, value) in [
            ("batch", json!("cpb_1")),
            ("attempt", json!("attempt")),
            ("digest", json!("digest")),
            ("recordIds", json!([id(0), id(1), id(2)])),
            ("separate", json!([id(1)])),
            ("totalCents", json!(812)),
            ("currency", json!("USD")),
            ("covered", json!(2)),
        ] {
            assert_eq!(told[name], value, "{name}");
        }
        for absent in ["parts", "another", "preferences"] {
            assert!(told.get(absent).is_none(), "{absent}");
        }
        let two = &told["packages"][0];
        assert_eq!(two["others"][0]["recordId"], id(2));
        assert_eq!(two["others"].as_array().map(Vec::len), Some(1));
        assert!(told["packages"][1].get("others").is_none());
        assert!(told["packages"][1].get("orders").is_none());
        // As it is read back.
        let package = Package::read(two).unwrap();
        assert_eq!(package.versions, [Some(1), Some(1)]);
        assert_eq!(package.orders[1], (id(2), "A-2".to_owned()));

        let another = json!({ "reason": "replacement", "basis": "of", "replaces": "pop_1" });
        let one = Review {
            another: Some(another.clone()),
            ..review(vec![frozen(&[0])])
        };
        let one = events(one, 1).unwrap();
        assert_eq!((one.len(), one[0].kind), (1, CONFIRMED_ANOTHER));
        assert_eq!(one[0].payload["another"], another);
    }

    #[test]
    fn a_longer_confirmation_is_recorded_in_parts() {
        for count in [101, 500] {
            let packages: Vec<Value> = (0..count).map(|n| frozen(&[n])).collect();
            let parts = events(review(packages), count).unwrap();
            assert_eq!(parts[0].kind, CONFIRMED_IN_PARTS);
            assert_eq!(parts[0].payload["parts"], parts.len());
            assert_eq!(parts[0].payload["covered"], count);
            let mut told: [Vec<Value>; 3] = Default::default();
            for (at, part) in parts.iter().enumerate() {
                if at > 0 {
                    assert_eq!(part.kind, CONFIRMED_PART);
                    assert_eq!(part.payload["part"], at);
                    assert!(part.payload.get("digest").is_none());
                }
                assert_eq!(part.payload["batch"], "cpb_1");
                assert!(bytes(&part.payload) <= MOST_BYTES);
                for (told, name) in told.iter_mut().zip(LISTS) {
                    told.extend(part.payload[name].as_array().unwrap().iter().cloned());
                }
            }
            let [records, separate, packages] = told;
            assert_eq!((records.len(), packages.len()), (count, count));
            assert_eq!(separate, [json!(id(1))]);
            let last = count - 1;
            assert_eq!(records[last], id(last));
            assert_eq!(packages[last]["recordId"], id(last));
        }
        // One package that no event can hold, and more than the parts can.
        let mut long = frozen(&[0]);
        long["inputs"] = "x".repeat(MOST_BYTES).into();
        assert!(events(review(vec![long]), 1).is_none());
        let mut half = frozen(&[0]);
        half["inputs"] = "x".repeat(MOST_BYTES / 2).into();
        assert!(events(review(vec![half; 2 * MOST_PARTS]), 1).is_none());
    }

    #[test]
    fn a_purchase_keeps_what_decides_its_price_and_no_address() {
        let plan = Plan {
            service: "Priority",
            is_letter: false,
            parcel_reasons: Vec::new(),
            signature: true,
            request: json!({
                "sender": { "name": "From" },
                "recipient": { "name": "To" },
                "package": { "weightOunces": 3.5 },
                "serviceLevel": "Priority",
                "deliveryConfirmation": "SIGNATURE",
            }),
        };
        let two = Package::read(&stored(frozen(&[0, 2]))).unwrap();
        let (first, second) = (id(0), id(2));
        let rest = format!(
            r#""batch":"cpb_1","subjectKind":"channel-fulfillment-record","subjectId":"{first}","orders":["{first}","{second}"],"serviceLevel":"Priority","amountCents":812,"currency":"USD","deliveryConfirmation":"SIGNATURE","insuranceAmount":null,"labelSize":null,"package":{{"weightOunces":3.5}}}}"#
        );
        let told = js::stringify(&request(None, "cpb_1", &two, &plan));
        assert_eq!(told, format!("{{{rest}"));
        let mut box_more = frozen(&[0, 2]);
        box_more["packageId"] = "cfp_1".into();
        let box_more = Package::read(&stored(box_more)).unwrap();
        for (another, begins) in [
            (
                json!({ "reason": "replacement", "basis": "of", "replaces": "pop_1" }),
                r#"{"another":"replacement","replaces":"pop_1","packageId":"cfp_1","#,
            ),
            (
                json!({ "reason": "second-box", "basis": "of" }),
                r#"{"another":"second-box","packageId":"cfp_1","#,
            ),
        ] {
            let told = js::stringify(&request(Some(&another), "cpb_1", &box_more, &plan));
            assert_eq!(told, format!("{begins}{rest}"));
        }
    }

    #[test]
    fn a_confirmation_names_what_was_reviewed() {
        let attempt = "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";
        let digest = "a1".repeat(32);
        let whole = json!({ "recordIds": [id(1)], "attempt": attempt, "digest": digest });
        let read = |body: &Value| confirmed(body.as_object().unwrap()).is_some();
        assert!(read(&whole));
        for (name, value) in [
            ("separate", json!([id(1)])),
            ("weights", json!({ id(1): 4.5 })),
            ("services", json!({ id(1): "Priority" })),
            ("another", json!({ "reason": "replacement" })),
        ] {
            let mut more = whole.clone();
            more[name] = value;
            assert!(read(&more), "{name}");
        }
        for (name, value) in [
            ("recordIds", json!([])),
            ("attempt", json!("1")),
            ("attempt", Value::Null),
            ("digest", json!(digest.to_uppercase())),
            ("digest", json!(digest[1..])),
            ("digest", Value::Null),
            ("another", Value::Null),
            ("cursor", json!("1")),
        ] {
            let mut wrong = whole.clone();
            wrong[name] = value.clone();
            assert!(!read(&wrong), "{name} {value}");
        }
        for name in ["recordIds", "attempt", "digest"] {
            let mut less = whole.clone();
            less.as_object_mut().unwrap().remove(name);
            assert!(!read(&less), "{name}");
        }
    }
}
