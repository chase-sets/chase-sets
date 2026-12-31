//! Return labels of a seller's channel orders, one at a time: `return-label.ts`, with `domain/return-label.ts`
//! and `return-labels.ts`. One is paid from the wallet of the seller who confirmed its price, and is never a
//! package of its order. The buyer's address is the one the seller enters. It goes to the carrier with the
//! review and the purchase, and is never in an event, an error, a log or a table: the purchase keeps a hash.

use crate::{
    channel_labels::{BUYS, DROPPED, Labels, Purchase, Recorded},
    label_check::Found,
    label_operations::Claim,
    label_orders::Order,
    label_plan::{inputs, is_complete, is_truthy, party},
    label_purchase::EXPIRED,
    label_review::Carrier,
    label_sale::{NOT_LIVE, Next, Sale},
    label_void,
    label_words::Reason,
    packages::uuid,
    packing::number,
    pick_queue::is_hex,
    pick_sources::safe,
    postage::{FRESH, Package, Postage, millis},
    recovery::hex,
    return_words as words,
    review_words::{NO_RATES, Named, TRY_AGAIN},
    ship_to::{Address, fields, printed, record_of, refused},
    text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_easypost::{Declined, Missed, Order as Parcel, Reviewed};
use chase_sets_event_store::{Context, now};
use chase_sets_fulfillment_postage_operation_runner::operation::{
    AMBIGUOUS, APPLIED, FAILED, INVOKING, RESERVED, SUCCEEDED,
};
use chase_sets_projection_runner::js;
use futures_util::future::join;
use http::StatusCode;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

/// `findShippedChannelOrders`: the shipped orders with this number, the newest first. The same number can be
/// on more than one marketplace.
const SHIPPED: &str = "\
SELECT member->>'recordId' AS id, max(page.dispatched_at) AS shipped_at
FROM fulfillment_channel_package_pages AS page
CROSS JOIN LATERAL jsonb_array_elements(page.members) AS member
WHERE page.seller_account_id = $1
  AND page.dispatched_at IS NOT NULL
  AND page.members @> jsonb_build_array(jsonb_build_object('externalOrderReference', $2::text))
  AND member->>'externalOrderReference' = $2
GROUP BY 1
ORDER BY shipped_at DESC, id
LIMIT 10";

/// `returnLabelKind`
const KIND: &str = "purchase-return-label";
/// `returnLabelService`: always tracked, never a letter.
const SERVICE: &str = "GroundAdvantage";
/// `maxPackageWeightOunces`
const HEAVIEST: f64 = 1_120.0;
/// The least a return parcel is told to be. USPS takes no smaller one, and its buyer packs it again.
const LEAST: [(&str, f64); 4] = [
    ("lengthInches", 6.0),
    ("widthInches", 4.0),
    ("heightInches", 0.75),
    ("weightOunces", 4.0),
];
/// The longest order number, as JavaScript counts it.
const LONGEST: usize = 128;

fn digest(parts: &Value) -> String {
    hex(js::stringify(parts))
}

/// `returnLabelKey`: names one confirmation.
fn key(seller: &str, attempt: &str) -> String {
    digest(&json!(["channel-return-label/v1", seller, attempt]))
}

/// `returnLabelBasis`: names the return labels an order had.
fn basis(mut ids: Vec<&str>) -> String {
    ids.sort_unstable();
    digest(&json!(["channel-return-label-basis/v1", ids]))
}

/// `returnLabelDigest`: names exactly what the seller reviewed.
fn reviewed(record: &str, inputs: &str, cents: i64, basis: &str) -> String {
    let name = "channel-return-label-review/v1";
    digest(&json!([name, record, inputs, cents, "USD", basis]))
}

/// `returnLabelRequest`: a parcel of the order's own planned size and weight, no smaller than USPS takes. None
/// where the order was not planned as one package, or is too heavy.
fn parcel(record: &Value, from: &Value, to: &Value) -> Option<Value> {
    let packages = record["packagePlan"]["packages"].as_array()?;
    let [package] = &packages[..] else {
        return None;
    };
    if package["weightOunces"].as_f64()? > HEAVIEST {
        return None;
    }
    let mut told = Map::new();
    told.insert("mailpieceClass".into(), "parcel".into());
    for (name, least) in LEAST {
        let planned = &package[name];
        let size = if planned.as_f64()? < least {
            number(least)
        } else {
            planned.clone()
        };
        told.insert(name.into(), size);
    }
    Some(json!({
        "subjectKind": "channel-fulfillment-record",
        "subjectId": record["channelFulfillmentRecordId"],
        "serviceLevel": SERVICE,
        "deliveryConfirmation": null,
        "insuranceAmount": null,
        "labelSize": "4x6",
        "sender": party(from),
        "recipient": party(to),
        "package": told,
    }))
}

/// `ReturnLabelState`
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum State {
    /// A request is on it now.
    Buying,
    /// One stopped before it was known to be bought, charged or closed.
    Checking,
    Bought,
    /// The carrier has not answered.
    Voiding,
    /// The carrier did not refund it, so it stays paid.
    Refused,
    Refunding,
    Refunded,
    /// A test label was given up.
    Voided,
}

impl State {
    /// `returnLabelState`, of a purchase that is not closed and of its void.
    fn of(purchase: &Purchase, void: Option<&Purchase>) -> Self {
        if !purchase.is(APPLIED) {
            // Nobody buys one any more of which it is not known what came.
            return if purchase.is_claimed && !purchase.is(AMBIGUOUS) {
                Self::Buying
            } else {
                Self::Checking
            };
        }
        match void {
            None => Self::Bought,
            Some(void) if void.is(RESERVED) => Self::Voiding,
            Some(_) if !purchase.is_real => Self::Voided,
            Some(void) if void.is(FAILED) => Self::Refused,
            Some(void) if void.is(APPLIED) => Self::Refunded,
            Some(_) => Self::Refunding,
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::Buying => "buying",
            Self::Checking => "checking",
            Self::Bought => "bought",
            Self::Voiding => "voiding",
            Self::Refused => "refused",
            Self::Refunding => "refunding",
            Self::Refunded => "refunded",
            Self::Voided => "voided",
        }
    }

    fn note(self) -> Option<&'static str> {
        Some(match self {
            Self::Buying => words::NOTE_BUYING,
            Self::Checking => words::NOTE_CHECKING,
            Self::Bought => return None,
            Self::Voiding => words::NOTE_VOIDING,
            Self::Refused => words::NOTE_REFUSED,
            Self::Refunding => words::NOTE_REFUNDING,
            Self::Refunded => words::NOTE_REFUNDED,
            Self::Voided => words::NOTE_VOIDED,
        })
    }

    /// `returnLabelGone`: it is given back for good, so its order can have another.
    fn is_gone(self) -> bool {
        matches!(self, Self::Refunding | Self::Refunded | Self::Voided)
    }
}

/// Why none can be bought for an order that stands like this. `is_sent` says that there is something to come
/// back, `is_one` that it was planned as one package, and `has_place` that it is known where that goes.
fn block(
    states: &[State],
    is_sent: bool,
    is_one: bool,
    has_place: bool,
) -> Option<&'static Reason> {
    let has = |of: &[State]| states.iter().any(|state| of.contains(state));
    if !is_sent {
        Some(&words::NOT_SHIPPED)
    } else if has(&[State::Buying, State::Checking]) {
        Some(&words::BUSY)
    } else if has(&[State::Voiding]) {
        Some(&words::VOIDING)
    } else if !states.iter().all(|state| state.is_gone()) {
        Some(&words::EXISTS)
    } else if !is_one {
        Some(&words::PACKAGE)
    } else {
        (!has_place).then_some(&words::SHIP_FROM)
    }
}

/// A purchase as it was read.
struct Return {
    purchase: Purchase,
    state: State,
}

impl Return {
    /// `ReturnLabel`
    fn told(&self, mode: &str) -> Value {
        let Self { purchase, state } = self;
        let label = &purchase.label;
        let is_bought = purchase.is(APPLIED);
        let named = |name: &str| Some(&label[name]).filter(|value| is_bought && is_truthy(value));
        let paid = Some(&label["postageAmountCents"]).filter(|cents| is_bought && !cents.is_null());
        let mut told = json!({
            "id": purchase.id,
            "state": state.name(),
            "amountCents": paid.unwrap_or(&purchase.intent["amountCents"]),
            "currency": purchase.intent["currency"],
            "confirmedAt": purchase.made,
        });
        let is_usable = matches!(state, State::Bought | State::Refused);
        let may_void = matches!(state, State::Bought | State::Voiding);
        let when = |is_so: bool| is_so.then_some(Value::Bool(true));
        let url = named("labelDocumentUrl").filter(|_| is_usable);
        for (name, value) in [
            ("trackingNumber", named("trackingIdentifier").cloned()),
            ("labelUrl", url.cloned()),
            ("testLabel", when(!purchase.is_real)),
            ("canCheck", when(*state == State::Checking)),
            ("canVoid", when(may_void && purchase.is_refundable(mode))),
            ("note", state.note().map(Value::from)),
        ] {
            if let Some(value) = value {
                told[name] = value;
            }
        }
        told
    }
}

/// `returnLabelPackage`: a purchase as the steps every channel label shares take it, from what its
/// confirmation kept.
fn package(purchase: &Purchase) -> Result<Package, Failed> {
    let intent = &purchase.intent;
    let stored = json!({
        "recordId": intent["recordId"],
        "externalOrderReference": intent["externalOrderReference"],
        "tenantId": purchase.tenant,
        "version": 0,
        "mailpiece": "parcel",
        "service": SERVICE,
        "amountCents": intent["amountCents"],
        "currency": intent["currency"],
    });
    Package::read(&stored).ok_or_else(unread)
}

/// An order with its return labels, as it stands now.
struct Returned {
    order: Order,
    labels: Vec<Return>,
    /// Where a return goes.
    to: Option<Value>,
    block: Option<&'static Reason>,
    basis: String,
}

impl Returned {
    fn named(&self) -> Named<'_> {
        Named::of(&self.order.record)
    }

    fn label(&self, id: &str) -> Option<&Return> {
        self.labels.iter().find(|label| label.purchase.id == id)
    }

    fn said(&self, why: &Reason) -> Value {
        let named = self.named();
        json!({ "reason": named.says(why.message), "nextAction": named.says(why.action) })
    }

    fn coded(&self, why: &Reason) -> Value {
        let mut told = self.said(why);
        told["code"] = why.name.into();
        told
    }

    /// `ChannelReturnLabels`, with what came of one purchase.
    fn told(&self, mode: &str, closed: Option<&Purchase>) -> Value {
        let record = &self.order.record;
        let labels = self.labels.iter().map(|label| label.told(mode));
        let mut told = json!({
            "recordId": self.order.id(),
            "externalOrderReference": record["externalOrderReference"],
            "providerKey": record["providerKey"],
            "labels": labels.collect::<Vec<_>>(),
            "to": self.to.as_ref().map(printed),
            "canReview": self.block.is_none(),
        });
        if let Some(block) = self.block {
            told["blocked"] = self.coded(block);
        }
        let closed = closed
            .filter(|closed| closed.is(FAILED) || (closed.is(RESERVED) && closed.why.is_some()));
        if let Some(closed) = closed {
            told["notBought"] = self.said(words::not_bought(closed.why.as_deref()));
        }
        told
    }
}

/// `failure` of a return label that cannot be bought now, with how its order stands.
fn blocked(returns: Value) -> Answer {
    let (status, code) = (StatusCode::CONFLICT, "return_blocked");
    let mut answer = refused(status, code, words::BLOCKED, words::CHECK_LABELS);
    answer.body["returns"] = returns;
    answer
}

fn missing() -> Answer {
    let (status, code) = (StatusCode::CONFLICT, "selection_unavailable");
    refused(status, code, words::MISSING, words::CHECK_NUMBER)
}

fn no_rates() -> Answer {
    let (status, code) = (StatusCode::SERVICE_UNAVAILABLE, "rates_unavailable");
    refused(status, code, NO_RATES, TRY_AGAIN).retry_after(5)
}

fn not_voidable() -> Answer {
    let (status, code) = (StatusCode::CONFLICT, "not_voidable");
    refused(status, code, words::NOT_VOIDABLE, words::CHECK_STATE)
}
/// A return label its seller confirms.
struct Wanted<'a> {
    record: &'a str,
    attempt: &'a str,
    digest: &'a str,
    cents: i64,
    from: Address,
}

impl Postage<'_> {
    /// Where a return of this order goes: every line shipped from there, at its address now.
    async fn comes_back_to(&self, order: &Order) -> Result<Option<Value>, Failed> {
        let lines = order.lines().iter();
        let places = lines.map(|line| line["storageLocationId"].as_str());
        let places: HashSet<Option<&str>> = places.collect();
        let ids: Vec<&str> = places.iter().copied().flatten().collect();
        let known = self.origins(&ids).await?;
        let addresses = places.iter().map(|id| id.and_then(|id| known.get(id)));
        let mut addresses = addresses.map(|address| address.unwrap_or(&Value::Null));
        let first = addresses.next().filter(|first| is_complete(Some(first)));
        let Some(first) = first else {
            return Ok(None);
        };
        let written = js::stringify(first);
        let is_one = addresses.all(|address| js::stringify(address) == written);
        Ok(is_one.then(|| first.clone()))
    }

    /// An order of the seller's with its return labels. None where it is not theirs, or more happened to it
    /// than being shipped.
    async fn returned(&self, record: &str) -> Result<Option<Returned>, Failed> {
        let Some(order) = self.sent(0, &[record]).await?.pop() else {
            return Ok(None);
        };
        let labels = self.labels.returns(&order.tenant, record).await?;
        let labels = labels.into_iter().map(|(purchase, void)| Return {
            state: State::of(&purchase, void.as_ref()),
            purchase,
        });
        let labels: Vec<Return> = labels.collect();
        let to = self.comes_back_to(&order).await?;
        // In test mode an order never ships, so its test label is enough to try a return with.
        let is_sent = order.is_dispatched
            || (self.labels.mode == "test"
                && self.labels.holding(&[record]).await?.get(record) == Some(&true));
        let states: Vec<State> = labels.iter().map(|label| label.state).collect();
        let packages = order.record["packagePlan"]["packages"].as_array();
        let is_one = packages.is_some_and(|packages| packages.len() == 1);
        let ids = labels.iter().map(|label| label.purchase.id.as_str());
        Ok(Some(Returned {
            block: block(&states, is_sent, is_one, to.is_some()),
            basis: basis(ids.collect()),
            order,
            labels,
            to,
        }))
    }

    /// The order as it stands now, and what came of one purchase of it.
    async fn shows(&self, record: &str, key: Option<&str>) -> Result<Answer, Failed> {
        let Some(returned) = self.returned(record).await? else {
            return Ok(missing());
        };
        let closed = match key {
            Some(key) => self.labels.by_key(&returned.order.tenant, key).await?,
            None => None,
        };
        Ok(Answer::ok(returned.told(self.labels.mode, closed.as_ref())))
    }

    /// `find`: the seller's shipped orders with this number, so that a return can start from it alone.
    async fn finds(&self, reference: &str) -> Result<Answer, Failed> {
        let binds = [Bind::Text(self.seller()), Bind::Text(reference)];
        let shipped = all(self.db, SHIPPED, &binds).await?;
        let ids = shipped.iter().map(|row| text(row, "id"));
        let ids: Vec<&str> = ids.collect::<Result<_, Failed>>()?;
        let orders = if ids.is_empty() {
            Vec::new()
        } else {
            self.sent(0, &ids).await?
        };
        let found = ids.iter();
        let found = found.filter_map(|id| orders.iter().find(|order| order.id() == *id));
        let found = found.map(|order| {
            json!({
                "recordId": order.id(),
                "externalOrderReference": order.record["externalOrderReference"],
                "providerKey": order.record["providerKey"],
            })
        });
        Ok(Answer::ok(json!({ "orders": found.collect::<Vec<_>>() })))
    }

    /// `review`: prices one return label from the address the seller entered. It buys and stores nothing.
    async fn prices(
        &self,
        carrier: &Carrier<'_>,
        record: &str,
        from: &Address,
    ) -> Result<Answer, Failed> {
        let Some(mut returned) = self.returned(record).await? else {
            return Ok(missing());
        };
        let from = from.told();
        let to = returned.to.clone().filter(|_| returned.block.is_none());
        let parcel = to.and_then(|to| {
            let request = parcel(&returned.order.record, &from, &to)?;
            Some((to, request))
        });
        let Some((to, request)) = parcel else {
            returned.block = returned.block.or(Some(&words::PACKAGE));
            return Ok(blocked(returned.told(self.labels.mode, None)));
        };
        let quote = async {
            if !Sale::of(self, carrier, None).is_sold() {
                return Err(Missed::Declined(Declined::Mode));
            }
            match Parcel::quoted(&request) {
                Some(parcel) => carrier.easypost.quote(&parcel).await,
                None => Err(Missed::Declined(Declined::Service)),
            }
        };
        let (quote, spendable) = join(quote, self.labels.spendable()).await;
        let spendable = spendable?;
        let (cents, is_refused) = match quote {
            Ok((cents, currency)) if currency == "USD" && cents >= 0 => (cents, false),
            // Nothing has a price here, and the review says why.
            Err(Missed::Declined(Declined::Mode)) => (0, true),
            _ => return Ok(no_rates()),
        };
        let mut funding = json!({ "kind": "test" });
        let mut blocker = is_refused.then(|| words::not_bought(Some(NOT_LIVE)));
        if let Some(spendable) = spendable {
            funding = json!({
                "kind": "wallet",
                "availableCents": spendable,
                "balanceAfterCents": spendable - cents,
            });
            if spendable < cents {
                funding["shortfallCents"] = (cents - spendable).into();
                blocker = blocker.or(Some(&words::SHORT));
            }
        }
        let order = &returned.order.record;
        let named = returned.named();
        let mut told = json!({
            "recordId": record,
            "externalOrderReference": order["externalOrderReference"],
            "providerKey": order["providerKey"],
            "digest": reviewed(record, &inputs(&request), cents, &returned.basis),
            "from": from,
            "to": printed(&to),
            "service": SERVICE,
            "weightOunces": request["package"]["weightOunces"],
            "amountCents": cents,
            "currency": "USD",
            "funding": funding,
            "canBuy": blocker.is_none(),
            "notes": words::NOTES.map(|note| named.says(note)),
        });
        if let Some(blocker) = blocker {
            told["blocker"] = returned.coded(blocker);
        }
        Ok(Answer::ok(told))
    }

    /// `buy`: buys one reviewed return label. The same confirmation sent again goes on with, or is answered
    /// with, the same purchase, and never makes another.
    async fn buys(&self, carrier: &Carrier<'_>, wanted: &Wanted<'_>) -> Result<Answer, Failed> {
        let (labels, record) = (&self.labels, wanted.record);
        let Some(returned) = self.returned(record).await? else {
            return Ok(missing());
        };
        let (order, from) = (&returned.order, wanted.from.told());
        let to = returned.to.as_ref();
        let request = to.and_then(|to| parcel(&order.record, &from, to));
        let asked = request.map(|request| (inputs(&request), request));
        let key = key(self.seller(), wanted.attempt);
        let sale = Sale::of(self, carrier, None);
        if let Some(known) = labels.by_key(&order.tenant, &key).await? {
            if known.kind != KIND || known.subject != record {
                return Ok(missing());
            }
            let is_same = |inputs: &String| {
                known.intent["inputs"] == inputs.as_str()
                    && safe(&known.intent["amountCents"]) == Some(wanted.cents)
            };
            if known.is(SUCCEEDED) {
                sale.finish(&package(&known)?, &known).await?;
            } else if let Some((_, request)) = asked.filter(|(inputs, _)| is_same(inputs)) {
                sale.buy_return(&known, &request).await?;
            }
            return self.shows(record, Some(&key)).await;
        }
        if returned.block.is_some() {
            return Ok(blocked(returned.told(labels.mode, None)));
        }
        let basis = &returned.basis;
        let confirmed = asked
            .filter(|(inputs, _)| reviewed(record, inputs, wanted.cents, basis) == wanted.digest);
        let Some((inputs, request)) = confirmed else {
            let (status, code) = (StatusCode::CONFLICT, "cannot_buy");
            return Ok(refused(status, code, words::CHANGED, words::REVIEW_AGAIN));
        };
        // `ReturnLabelIntent`
        let intent = json!({
            "recordId": record,
            "externalOrderReference": order.record["externalOrderReference"],
            "serviceLevel": SERVICE,
            "amountCents": wanted.cents,
            "currency": "USD",
            "inputs": inputs,
            "requestedBy": {
                "tenantId": labels.context.tenant_id,
                "userId": labels.context.performed_by_user_id,
            },
        });
        // Of all that were confirmed while the order had the same return labels one is bought, and the others
        // are recorded as closed.
        let recorded = Recorded {
            key: &key,
            kind: KIND,
            hash: wanted.digest,
            target: &format!("return:{record}:{}:{basis}", labels.mode),
            record,
            tenant: &order.tenant,
            request: &intent,
        };
        let purchase = labels.record(&recorded).await?;
        sale.buy_return(&purchase, &request).await?;
        self.shows(record, Some(&key)).await
    }

    /// `check`: finds out how a purchase that stopped ended, and finishes it. It is paid as whoever confirmed
    /// it would have paid it, and nothing is bought but the one shipment it named.
    async fn checks(
        &self,
        carrier: &Carrier<'_>,
        record: &str,
        id: &str,
    ) -> Result<Answer, Failed> {
        let Some(returned) = self.returned(record).await? else {
            return Ok(missing());
        };
        let Some(Return { purchase, state }) = returned.label(id) else {
            return Ok(missing());
        };
        if *state != State::Checking {
            return Ok(Answer::ok(returned.told(self.labels.mode, None)));
        }
        let by = |name: &str| {
            let by = purchase.intent["requestedBy"][name].as_str();
            by.map(str::to_owned).ok_or_else(unread)
        };
        let context = Context {
            tenant_id: by("tenantId")?,
            performed_by_user_id: by("userId")?,
            trace: None,
            ..self.labels.context.clone()
        };
        let labels = Labels {
            context: &context,
            ..self.labels
        };
        let payer = Postage::new(self.sources, labels);
        let sale = Sale::of(&payer, carrier, None);
        let mut purchase = purchase.clone();
        if purchase.is(INVOKING) {
            purchase = labels.expire(purchase).await?;
        }
        if purchase.is(SUCCEEDED) {
            sale.finish(&package(&purchase)?, &purchase).await?;
        } else if purchase.is(RESERVED) {
            labels.close_unstarted(&purchase, DROPPED).await?;
        } else if purchase.is(AMBIGUOUS) {
            sale.find_return(&purchase).await?;
        }
        self.shows(record, Some(&purchase.key)).await
    }

    /// `void`: gives a return label back to the carrier. Asked again it goes on with the same void.
    async fn gives_back(
        &self,
        carrier: &Carrier<'_>,
        record: &str,
        id: &str,
    ) -> Result<Answer, Failed> {
        let Some(returned) = self.returned(record).await? else {
            return Ok(missing());
        };
        let Some(Return { purchase, state }) = returned.label(id) else {
            return Ok(missing());
        };
        let labels = &self.labels;
        let is_ours =
            matches!(state, State::Bought | State::Voiding) && purchase.is_refundable(labels.mode);
        let Some(shipment) = purchase.shipment.as_deref().filter(|_| is_ours) else {
            return Ok(not_voidable());
        };
        // It is of no batch, and whatever follows voids needs a name there that no batch has.
        let (batch, package) = (format!("return:{id}"), package(purchase)?);
        let of = (id, shipment);
        let asked = label_void::request(&batch, &package, of, labels.context, false);
        let is_asked = labels.void_return(carrier.easypost, purchase, &asked);
        if !is_asked.await? {
            return Ok(not_voidable());
        }
        self.shows(record, None).await
    }
}

impl Sale<'_> {
    /// `purchase`: buys a confirmed return label on the one shipment its purchase makes, or goes on with that.
    async fn buy_return(&self, purchase: &Purchase, request: &Value) -> Result<(), Failed> {
        if !purchase.is(RESERVED) {
            return Ok(());
        }
        let package = package(purchase)?;
        // Another request has it, or it moved on.
        let Some(claim) = self.postage.labels.claim(purchase, BUYS).await? else {
            return Ok(());
        };
        let next = self.prepare(&package, purchase, &claim, request).await;
        self.go_on(&package, &claim, next, Some(request)).await
    }

    async fn prepare(
        &self,
        package: &Package,
        purchase: &Purchase,
        claim: &Claim,
        request: &Value,
    ) -> Result<Next, Failed> {
        // Whoever had it before may have begun to close it, or made its shipment.
        let Some(purchase) = self.postage.labels.again(purchase).await? else {
            return Ok(Next::Lost);
        };
        if let Some(why) = &purchase.why {
            return Ok(Next::closes(why));
        }
        if millis(&now())? - millis(&purchase.made)? > FRESH {
            return Ok(Next::closes(EXPIRED));
        }
        self.begin(package, &purchase, claim, request).await
    }

    /// Looks on its one shipment for the label of a purchase of which nobody knows what came. Only where it has
    /// none is the same shipment bought now.
    async fn find_return(&self, purchase: &Purchase) -> Result<(), Failed> {
        let Some(shipment) = purchase.shipment.as_deref() else {
            return Ok(());
        };
        let package = package(purchase)?;
        let Some(claim) = self.postage.labels.claim(purchase, BUYS).await? else {
            return Ok(());
        };
        let currency = purchase.intent["currency"].as_str();
        let asked = Reviewed {
            shipment,
            service: SERVICE,
            insurance: None,
            cents: package.cents,
            currency: currency.unwrap_or_default(),
            is_sold: self.is_sold(),
        };
        let found: Result<Option<Found>, Failed> = match self.look(&asked).await {
            Ok(None) => self.buy_again(&package, &claim, &asked).await,
            found => found,
        };
        self.settle(&package, &claim, found).await
    }
}

/// What a seller asks for.
#[derive(Clone, Copy, Debug)]
pub enum Step {
    Read,
    Find,
    Review,
    Buy,
    Check,
    Void,
}

/// An order number, without the white space around it.
fn reference(body: Option<&Value>) -> Option<&str> {
    let typed = fields(body, &["externalOrderReference"])?;
    let reference = js::trim(typed.get("externalOrderReference")?.as_str()?);
    let is_right = !reference.is_empty()
        && js::length(reference) <= LONGEST
        && !reference.chars().any(char::is_control);
    is_right.then_some(reference)
}

/// The order and the purchase its read named.
fn one(body: Option<&Value>) -> Option<(&str, &str)> {
    let fields = fields(body, &["recordId", "id"])?;
    let id = fields.get("id")?.as_str()?;
    let is_id = |id: &str| {
        let is_right = |byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f' | b'-');
        id.len() == 36 && id.bytes().all(is_right)
    };
    let is_id = id.strip_prefix("pop_").is_some_and(is_id);
    is_id.then_some((record_of(fields)?, id))
}

/// The buyer's address as the seller typed it, or what of it no label prints.
fn entered(typed: Option<&Value>) -> Result<Address, Answer> {
    Address::entered(typed.unwrap_or(&Value::Null)).map_err(|invalid| {
        let (status, code) = (StatusCode::BAD_REQUEST, "address_invalid");
        let mut answer = refused(status, code, words::INVALID, words::CHECK_PARTS);
        answer.body["invalid"] = json!(invalid);
        answer
    })
}

fn invalid() -> Answer {
    Answer::refused(StatusCode::BAD_REQUEST, "validation_failed", None)
}

/// What a seller confirms, or why that is nothing to buy.
fn confirmed(body: Option<&Value>) -> Result<Wanted<'_>, Answer> {
    let names = ["recordId", "attempt", "digest", "amountCents", "from"];
    let fields = fields(body, &names).ok_or_else(invalid)?;
    let named = || {
        let digest = fields.get("digest")?.as_str();
        let digest = digest.filter(|digest| digest.len() == 64 && is_hex(digest))?;
        let cents = safe(fields.get("amountCents")?).filter(|cents| *cents >= 0)?;
        Some((record_of(fields)?, uuid(fields, "attempt")?, digest, cents))
    };
    let (record, attempt, digest, cents) = named().ok_or_else(invalid)?;
    Ok(Wanted {
        record,
        attempt,
        digest,
        cents,
        from: entered(fields.get("from"))?,
    })
}

/// What a seller asks the price of.
fn unpriced(body: Option<&Value>) -> Result<(&str, Address), Answer> {
    let fields = fields(body, &["recordId", "from"]).ok_or_else(invalid)?;
    let record = record_of(fields).ok_or_else(invalid)?;
    Ok((record, entered(fields.get("from"))?))
}

/// Answers for a caller who may. Without an account at the carrier there is no `postage`, and nothing is read.
pub async fn make(
    postage: Option<(&Postage<'_>, Carrier<'_>)>,
    body: Body,
    step: Step,
) -> Result<Answer, Failed> {
    let body = match body.read().await {
        Ok(body) => coerce::parse(&body),
        Err(refused) => return Ok(refused),
    };
    let Some((postage, carrier)) = postage else {
        return Ok(Answer::relayed());
    };
    if body.is_none() && matches!(step, Step::Review | Step::Buy) {
        // Half of a surrogate pair in a part of the address is told by that part's name.
        return Ok(Answer::relayed());
    }
    let body = body.as_ref();
    match step {
        Step::Read => match fields(body, &["recordId"]).and_then(record_of) {
            Some(record) => postage.shows(record, None).await,
            None => Ok(invalid()),
        },
        Step::Find => match reference(body) {
            Some(reference) => postage.finds(reference).await,
            None => Ok(invalid()),
        },
        Step::Review => match unpriced(body) {
            Ok((record, from)) => postage.prices(&carrier, record, &from).await,
            Err(refused) => Ok(refused),
        },
        Step::Buy => match confirmed(body) {
            Ok(wanted) => postage.buys(&carrier, &wanted).await,
            Err(refused) => Ok(refused),
        },
        Step::Check | Step::Void => match one(body) {
            Some((record, id)) if matches!(step, Step::Void) => {
                postage.gives_back(&carrier, record, id).await
            }
            Some((record, id)) => postage.checks(&carrier, record, id).await,
            None => Ok(invalid()),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buyer() -> Value {
        json!({
            "name": "Synthetic Buyer",
            "line1": "9 Buyer Way",
            "line2": "",
            "city": "Denver",
            "state": "CO",
            "postalCode": "80202",
        })
    }

    fn seller() -> Value {
        json!({
            "name": "Synthetic Seller",
            "line1": "2 Test St",
            "line2": null,
            "city": "Austin",
            "state": "TX",
            "postalCode": "78701",
            "country": "US",
        })
    }

    fn planned(packages: Value) -> Option<Value> {
        let record = json!({
            "channelFulfillmentRecordId": "cfr_1",
            "packagePlan": { "packages": packages },
        });
        let from = Address::entered(&buyer()).unwrap().told();
        parcel(&record, &from, &seller())
    }

    #[test]
    fn it_goes_from_the_buyer_to_the_seller_as_a_parcel_usps_takes() {
        let letter = json!({
            "lengthInches": 6, "widthInches": 3.5, "heightInches": 0.1, "weightOunces": 1,
        });
        let least = planned(json!([letter])).unwrap();
        assert_eq!(least["sender"]["street1"], "9 Buyer Way");
        assert_eq!(least["recipient"]["street1"], "2 Test St");
        assert_eq!(least["package"]["mailpieceClass"], "parcel");
        // `shipmentInputs` of the same request.
        assert_eq!(
            inputs(&least),
            "59bcd88b3cc2172515c9b00811017866e85e9abe9c315617ac0608e2fa899390"
        );
        let mut large = json!({
            "lengthInches": 12, "widthInches": 9, "heightInches": 4, "weightOunces": 1120,
        });
        let whole = planned(json!([large])).unwrap();
        for (name, _) in LEAST {
            assert_eq!(whole["package"][name], large[name], "{name}");
        }
        large["weightOunces"] = json!(1_120.5);
        for none in [json!([]), json!([letter, letter]), json!([large])] {
            assert_eq!(planned(none.clone()), None, "{none}");
        }
    }

    #[test]
    fn its_names_are_those_of_the_typescript() {
        assert_eq!(
            key("acc_1", "a"),
            "e67de2df2ad6c3e7e5a00abedf3596bf2c3bfc90c10060c451b00ec57e5e140c"
        );
        assert_eq!(
            basis(vec!["pop_2", "pop_1"]),
            "51409f801a1a84c075c624d06fedf956964987ae6f30d152b338442c3358552e"
        );
        assert_eq!(
            basis(Vec::new()),
            "68ec70e2dbefc3452004f00c68fc86c5c64bc5e18161180f58d04f7ec60eb76b"
        );
        assert_eq!(
            reviewed("cfr_1", "i", 499, "b"),
            "7c93c5ee6a1710edc05e0b52cb28e3f927d10dbbe5f92fce8d166f43480c5790"
        );
    }

    #[test]
    fn it_stands_as_its_purchase_and_its_void_say() {
        let bought = || Purchase::told(APPLIED, true);
        let void = |status| Some(Purchase::told(status, true));
        let claimed = |status| {
            let mut purchase = Purchase::told(status, true);
            purchase.is_claimed = true;
            purchase
        };
        for (purchase, void, state, is_gone) in [
            (claimed(RESERVED), None, State::Buying, false),
            (claimed(INVOKING), None, State::Buying, false),
            (claimed(AMBIGUOUS), None, State::Checking, false),
            (Purchase::told(INVOKING, true), None, State::Checking, false),
            (
                Purchase::told(SUCCEEDED, true),
                None,
                State::Checking,
                false,
            ),
            (bought(), None, State::Bought, false),
            (bought(), void(RESERVED), State::Voiding, false),
            (bought(), void(FAILED), State::Refused, false),
            (bought(), void(SUCCEEDED), State::Refunding, true),
            (bought(), void(APPLIED), State::Refunded, true),
            (
                Purchase::told(APPLIED, false),
                void(FAILED),
                State::Voided,
                true,
            ),
            (
                Purchase::told(APPLIED, false),
                void(RESERVED),
                State::Voiding,
                false,
            ),
        ] {
            let found = State::of(&purchase, void.as_ref());
            assert_eq!(found, state);
            assert_eq!(found.is_gone(), is_gone, "{found:?}");
        }
    }

    #[test]
    fn an_order_says_the_first_thing_that_is_in_the_way_of_another() {
        let why = |states: &[State], is_sent, is_one, has_place| {
            block(states, is_sent, is_one, has_place).map(|why| why.name)
        };
        use State::*;
        assert_eq!(why(&[], true, true, true), None);
        assert_eq!(why(&[Refunding, Refunded, Voided], true, true, true), None);
        assert_eq!(why(&[Buying], false, false, false), Some("not-shipped"));
        for busy in [Buying, Checking] {
            assert_eq!(why(&[Voiding, busy], true, false, false), Some("busy"));
        }
        assert_eq!(why(&[Bought, Voiding], true, false, false), Some("voiding"));
        for there in [Bought, Refused] {
            assert_eq!(why(&[Voided, there], true, false, false), Some("exists"));
        }
        assert_eq!(why(&[Voided], true, false, false), Some("package"));
        assert_eq!(why(&[Voided], true, true, false), Some("ship-from"));
    }

    #[test]
    fn only_a_label_that_can_be_used_is_told_with_its_document() {
        let bought = |is_real| {
            let mut purchase = Purchase::told(APPLIED, is_real);
            purchase.label = json!({
                "postageAmountCents": 450,
                "trackingIdentifier": "9400",
                "labelDocumentUrl": "https://labels.example/1.pdf",
            });
            purchase.intent = json!({ "amountCents": 499, "currency": "USD" });
            purchase
        };
        let told = |purchase, state| Return { purchase, state }.told("production");
        let usable = told(bought(true), State::Bought);
        assert_eq!(usable["amountCents"], 450);
        assert_eq!(usable["labelUrl"], "https://labels.example/1.pdf");
        assert_eq!(usable["canVoid"], true);
        assert!(usable.get("testLabel").is_none() && usable.get("note").is_none());
        let refused = told(bought(true), State::Refused);
        assert!(refused.get("labelUrl").is_some() && refused.get("canVoid").is_none());
        for state in [State::Voiding, State::Refunding, State::Refunded] {
            assert!(
                told(bought(true), state).get("labelUrl").is_none(),
                "{state:?}"
            );
        }
        // One of the other mode is not this account's to give back.
        let test = told(bought(false), State::Bought);
        assert_eq!(test["testLabel"], true);
        assert!(test.get("canVoid").is_none());
        let mut unknown = bought(true);
        unknown.status = AMBIGUOUS.into();
        let unknown = told(unknown, State::Checking);
        assert_eq!(unknown["amountCents"], 499);
        assert_eq!(unknown["canCheck"], true);
        assert!(unknown.get("trackingNumber").is_none());
    }

    #[test]
    fn a_request_says_what_it_is_about_and_nothing_else() {
        let record = format!("cfr_{}", "a1".repeat(32));
        let id = "pop_0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f";
        let named = json!({ "recordId": record, "id": id });
        assert_eq!(one(Some(&named)), Some((record.as_str(), id)));
        for wrong in [
            json!({ "recordId": record }),
            json!({ "recordId": record, "id": id[4..] }),
            json!({ "recordId": record, "id": id.to_uppercase() }),
            json!({ "recordId": "cfr_1", "id": id }),
            json!({ "recordId": record, "id": id, "more": 1 }),
        ] {
            assert_eq!(one(Some(&wrong)), None, "{wrong}");
        }

        let asked = |typed: Value| {
            let body = json!({ "externalOrderReference": typed });
            reference(Some(&body)).map(str::to_owned)
        };
        assert_eq!(asked(json!(" A-1 \n")), Some("A-1".into()));
        assert_eq!(asked("x".repeat(128).into()), Some("x".repeat(128)));
        for wrong in [
            json!(" "),
            json!("a\u{7}b"),
            json!(1),
            "x".repeat(129).into(),
            "\u{1f600}".repeat(65).into(),
        ] {
            assert_eq!(asked(wrong.clone()), None, "{wrong}");
        }
    }

    #[test]
    fn a_confirmation_names_its_review_its_price_and_a_whole_address() {
        let digest = "a1".repeat(32);
        let whole = json!({
            "recordId": format!("cfr_{digest}"),
            "attempt": "0a1b2c3d-0a1b-0a1b-0a1b-0a1b2c3d4e5f",
            "digest": digest,
            "amountCents": 499,
            "from": buyer(),
        });
        let read = |body: &Value| confirmed(Some(body)).err().map(|answer| answer.body);
        assert!(read(&whole).is_none());
        for (name, value) in [
            ("recordId", json!("cfr_1")),
            ("attempt", json!("1")),
            ("digest", digest.to_uppercase().into()),
            ("amountCents", json!(-1)),
            ("amountCents", json!(4.5)),
            ("amountCents", json!("499")),
            ("more", json!(1)),
        ] {
            let mut wrong = whole.clone();
            wrong[name] = value;
            let told = read(&wrong).unwrap();
            assert!(told.get("invalid").is_none(), "{name}");
        }
        let mut nowhere = whole.clone();
        nowhere["from"]["state"] = "XX".into();
        let told = read(&nowhere).unwrap();
        assert_eq!(told["invalid"], json!(["state"]));
        // What was typed is not told again.
        assert!(!told.to_string().contains("Buyer"));
    }
}
