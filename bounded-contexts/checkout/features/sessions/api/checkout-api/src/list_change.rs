//! One change of a Sell List: `sell-list-attempt.ts`, and what `runtime.ts` and `route.ts` of the Sell
//! List make of a request and of its result. As with a cart, what the list gains and the result are
//! stored together or not at all.

use crate::{
    Row,
    attempts::{Asked, MOST_COMMANDS, is_attempt, is_target},
    cart_attempt::{Buyer, Change, DECIDED_AGAIN, ITEM, Product, hash, misshapen, short},
    cart_commands::{options, text},
    cart_state::{Refused, trimmed},
    list_lines::{LISTED, List, OFFERED, Price, Sale, Terms, is_product, quantity},
    offer_match,
};
use chase_sets_api_mounts::{
    Answer, Failed, coerce,
    rows::{Bind, all, unread},
};
use chase_sets_event_store::{NewEvent, StoreError, Type, create_id, read_stream};
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Value, json};

/// `MAX_ANONYMOUS_SELL_LIST_LINES`
pub(crate) const MOST_GUEST_LINES: usize = 50;
pub(crate) const PRUNE: &str = "\
DELETE FROM checkout_sell_list_line_pages
WHERE seller_account_id = $1
  AND line_id = ANY($2::text[])";

pub(crate) const NO_ATTEMPT: &str = "A bounded caller-created Sell List attempt is required.";
pub(crate) const UNAPPLIED: &str = "Sell List attempt could not be applied.";
pub(crate) const NOT_ITS_OWN: &str = "Sell List owner changed.";
pub(crate) const FULL: &str = "Anonymous Sell List line limit exceeded.";
pub(crate) const NO_ITEM: &str = "Catalog item not found.";
pub(crate) const INACTIVE: &str = "Sell list lines may only reference active catalog items.";
pub(crate) const ANOTHER_PRODUCT: &str =
    "Sell list product id does not match the selected options.";
pub(crate) const NO_OFFER: &str = "This Offer cannot be added to your Sell List.";
pub(crate) const OFFER_CHANGED: &str =
    "This Offer or its Listing has changed. Reload it to see the current terms.";

pub(crate) const STREAM: &str = "checkout.sell-list-";
const LINE: &str = "sell-list-line";
const BATCH: &str = "sell-list-batch";
/// What is about more than one line, or a new one, names the whole list.
const TARGET: &str = "sell-list";

/// The ways to change a Sell List, each a route.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Way {
    Add,
    Remove,
    RemoveMany,
}

#[derive(Debug, PartialEq)]
enum Command {
    Add(Box<Add>),
    Remove(String),
}

/// `parseSellListLineBody`. The words somebody sends are not read, nor who is said to buy.
#[derive(Debug, Default, PartialEq)]
struct Add {
    is_offer: bool,
    offer: Option<String>,
    listing: Option<String>,
    item: String,
    product: String,
    options: Vec<(String, String)>,
    quantity: Option<f64>,
    offered: Said,
    listed: Said,
    is_listed_else: bool,
    minimum: Option<String>,
}

/// A price as its sender saw it.
#[derive(Debug, Default, PartialEq)]
struct Said {
    amount: Option<String>,
    currency: Option<String>,
    version: Option<f64>,
}

/// One request.
#[derive(Debug, PartialEq)]
struct Write {
    attempt: String,
    kind: &'static str,
    target: String,
    commands: Vec<Command>,
}

/// Why a request changes nothing, and is not recorded either.
#[derive(Debug, PartialEq)]
enum Stop {
    Told(Answer),
    Failed(Failed),
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

fn refused(code: &str, message: &str) -> Stop {
    Stop::Told(Answer::error(StatusCode::BAD_REQUEST, code, message))
}

fn failed(why: &str) -> Failed {
    Failed(why.into())
}

/// The body of a request. A line is taken out also by one that is no JSON.
pub fn body(way: Way, bytes: &[u8]) -> Result<Value, Failed> {
    match coerce::parse(bytes) {
        None if way == Way::Remove => Ok(json!({})),
        body => body.ok_or_else(|| failed("the body of a request is no JSON")),
    }
}

/// `named` is the line in the path.
pub async fn change(
    seller: &Buyer<'_>,
    way: Way,
    body: &Value,
    named: &str,
) -> Result<Answer, Failed> {
    match way.changed(seller, body, named).await {
        Ok(answer) | Err(Stop::Told(answer)) => Ok(answer),
        Err(Stop::Failed(failed)) => Err(failed),
    }
}

impl Way {
    async fn changed(self, seller: &Buyer<'_>, body: &Value, named: &str) -> Result<Answer, Stop> {
        let write = self.write(body, named)?;
        let (result, is_gone) = execute(seller, &write, &hash(body)).await?;
        // A page can still show a line its list does not have.
        if self == Self::Remove && is_gone && is_done(&result) {
            prune(seller, &write.target).await?;
        }
        Ok(self.told(seller.owner, &write.target, result))
    }

    fn write(self, body: &Value, named: &str) -> Result<Write, Stop> {
        let attempt = || {
            // `null.attemptId` throws.
            if body.is_null() {
                return Err(failed("a request asks nothing"));
            }
            Ok(text(body.get("attemptId"))?.unwrap_or_default())
        };
        match self {
            Self::Add => Ok(Write {
                attempt: attempt()?,
                kind: LINE,
                target: TARGET.into(),
                commands: vec![Command::Add(Box::new(add(body)?))],
            }),
            Self::Remove => {
                let line = line(named)?;
                Ok(Write {
                    attempt: attempt()?,
                    kind: LINE,
                    target: line.clone(),
                    commands: vec![Command::Remove(line)],
                })
            }
            Self::RemoveMany => {
                let attempt = attempt()?;
                let lines = body.get("lineIds").and_then(Value::as_array);
                let commands = lines.into_iter().flatten().map(|id| {
                    let id = coerce::string(id);
                    let id = id.ok_or_else(|| failed("an id cannot be made a text"))?;
                    line(&id).map(Command::Remove)
                });
                Ok(Write {
                    attempt,
                    kind: BATCH,
                    target: TARGET.into(),
                    commands: commands.collect::<Result<_, _>>()?,
                })
            }
        }
    }

    /// What its sender reads of an attempt's result: `attemptLineResult`, `writeError` and the answers
    /// of each route.
    fn told(self, owner: &str, target: &str, result: Value) -> Answer {
        let is_conflict = result["ownerStatus"] == "conflict";
        let or = |status| match is_conflict {
            true => StatusCode::CONFLICT,
            false => status,
        };
        let line = result["vector"][0].clone();
        if self == Self::RemoveMany {
            let version = line.get("version").cloned().unwrap_or_else(|| 0.into());
            let status = &result["ownerStatus"];
            let told =
                json!({ "id": owner, "version": version, "status": status, "attempt": result });
            return Answer::new(or(StatusCode::OK), told);
        }
        if !is_done(&result) {
            let message = line["message"].as_str().unwrap_or(UNAPPLIED);
            let code = match is_conflict {
                true => "checkout_attempt_conflict",
                false => "checkout_attempt_unresolved",
            };
            return Answer::error(or(StatusCode::BAD_REQUEST), code, message);
        }
        let version = &line["version"];
        if self == Self::Remove {
            let told =
                json!({ "id": target, "version": version, "status": "removed", "attempt": result });
            return Answer::ok(told);
        }
        let (id, status) = (&line["lineId"], &line["status"]);
        let mut told = json!({ "id": id, "version": version, "status": status, "attempt": result });
        if let Some(receipt) = result.get("commitReceipt") {
            told["commandReceipt"] = receipt_of(receipt);
        }
        Answer::new(StatusCode::CREATED, told)
    }
}

/// `pruneProjectedSellListLines`
async fn prune(seller: &Buyer<'_>, line: &str) -> Result<(), Failed> {
    let lines = [line];
    let lines = lines.as_slice();
    let mut db = seller.db.session().await?;
    let binds: [chase_sets_event_store::Param<'_>; 2] =
        [(&seller.owner, Type::TEXT), (&lines, Type::TEXT_ARRAY)];
    db.execute(PRUNE, &binds).await?;
    Ok(())
}

/// Whether the one command of an attempt did what it was for.
fn is_done(result: &Value) -> bool {
    result["ownerStatus"] == "committed" && result["vector"][0]["outcome"] == "succeeded"
}

/// `commandReceiptFromStoredEvent`
pub(crate) fn receipt_of(receipt: &Value) -> Value {
    let (event, position) = (&receipt["eventId"], &receipt["globalPosition"]);
    json!({
        "mode": "eventual",
        "commitPosition": position,
        "commitEventIds": [event],
        "commitPositions": [{
            "sourceContextName": crate::NAME,
            "maxGlobalPosition": position,
            "eventIds": [event],
        }],
    })
}

/// `parseTypedIdBoundary` of a line
fn line(id: &str) -> Result<String, Stop> {
    let id = js::trim(id);
    if id.starts_with("sll_") {
        return Ok(id.to_owned());
    }
    let detail = json!({
        "field": "lineId",
        "code": "invalid_id_prefix",
        "message": "Expected an ID starting with sll_.",
    });
    let error = json!({
        "code": "validation_failed",
        "message": "lineId must start with sll_.",
        "details": [detail],
    });
    let answer = Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }));
    Err(Stop::Told(answer))
}

fn add(body: &Value) -> Result<Add, Failed> {
    let said = |name: &str| text(body.get(name));
    let is = |name: &str, word: &str| body.get(name).is_some_and(|said| said == word);
    let number = |name: &str| {
        let said = body.get(name).filter(|said| !said.is_null());
        let number = said.map(|said| {
            let number = coerce::number(said);
            number.ok_or_else(|| failed("a value cannot be made a number"))
        });
        number.transpose()
    };
    let price = |[amount, currency, version]: [&str; 3]| {
        Ok::<_, Failed>(Said {
            amount: said(amount)?,
            currency: said(currency)?,
            version: number(version)?,
        })
    };
    // Who buys, and the words of the card, are not read. What cannot be made a text is refused all
    // the same.
    for name in [
        "buyerAccountId",
        "buyerDisplayName",
        "itemTitle",
        "itemSubtitle",
        "productSummary",
    ] {
        said(name)?;
    }
    Ok(Add {
        is_offer: is("lineType", "selected-offer"),
        offer: said("offerId")?,
        listing: said("listingId")?,
        item: said("catalogItemId")?.unwrap_or_default(),
        product: said("productId")?.unwrap_or_default(),
        options: options(body.get("selectedOptions"))?,
        quantity: number("quantity")?,
        offered: price(OFFERED)?,
        listed: price(LISTED)?,
        is_listed_else: is("fallbackMode", "create-listing"),
        minimum: said("minimumListingPriceAmount")?,
    })
}

/// `executeSellListAttempt`: the result, and whether the line a first request takes out was not there.
async fn execute(seller: &Buyer<'_>, write: &Write, hash: &str) -> Result<(Value, bool), Stop> {
    let is_asked = is_attempt(&write.attempt)
        && is_target(&write.target)
        && (1..=MOST_COMMANDS).contains(&write.commands.len());
    if !is_asked {
        return Err(refused("checkout_attempt_required", NO_ATTEMPT));
    }
    let asked = Asked::named(
        seller.owner,
        write.kind,
        &write.target,
        hash,
        &write.attempt,
    );
    if let Some(told) = asked.known(seller.db).await? {
        return Ok((told, false));
    }
    let stream = format!("{STREAM}{}", seller.owner);
    for _ in 0..=DECIDED_AGAIN {
        let mut decided = Decided::read(seller, &stream).await?;
        let version = decided.version;
        let is_gone = decided.list.line(&write.target).is_none();
        let mut told = Vec::new();
        for command in &write.commands {
            told.push(decided.apply(seller, command).await?);
        }
        let after = version + decided.events.len() as i64;
        let vector = write.commands.iter().zip(told).enumerate();
        let vector = vector.map(|(index, (command, done))| outcome(index, command, done, after));
        let mut result = asked.answer("committed");
        result["vector"] = Value::Array(vector.collect());
        let change = Change {
            stream: &stream,
            version,
            events: &decided.events,
        };
        if let Some(told) = seller.stored(&asked, &[change], result).await? {
            return Ok((told.result, is_gone));
        }
    }
    let mut result = asked.answer("failed-safe");
    result["reason"] = "cart-changed".into();
    let told = seller.stored(&asked, &[], result).await?;
    let told = told.ok_or_else(|| Failed::from(StoreError::Conflict))?;
    Ok((told.result, false))
}

/// A list as it was read, and as the commands so far leave it.
struct Decided {
    list: List,
    version: i64,
    events: Vec<NewEvent>,
}

/// The line a command was about, and what became of it.
type Done = Result<(String, &'static str), Refused>;

impl Decided {
    async fn read(seller: &Buyer<'_>, stream: &str) -> Result<Self, Stop> {
        let history = {
            let mut db = seller.db.session().await.map_err(Failed::from)?;
            let history = read_stream(&mut db, stream, usize::MAX).await;
            history.map_err(Failed::from)?
        };
        let list = List::of(&history);
        let list = list.ok_or_else(|| failed("a Sell List's history cannot be read"))?;
        let by = list.seller.as_deref().filter(|by| !by.is_empty());
        if by.is_some_and(|by| by != seller.owner) {
            return Err(refused("validation_failed", NOT_ITS_OWN));
        }
        Ok(Self {
            list,
            version: history.last().map_or(0, |event| event.version),
            events: Vec::new(),
        })
    }

    fn take(&mut self, event: NewEvent) {
        let data = event.payload.as_object();
        data.and_then(|data| self.list.take(event.kind, data))
            .expect("an event this just made");
        self.events.push(event);
    }

    /// One that is refused changes nothing, and the others go on.
    async fn apply(&mut self, seller: &Buyer<'_>, command: &Command) -> Result<Done, Failed> {
        let add = match command {
            // One that is not there is removed already.
            Command::Remove(line) => {
                if let Ok(event) = self.list.remove(line) {
                    self.take(event);
                }
                return Ok(Ok((line.clone(), "removed")));
            }
            Command::Add(add) => add,
        };
        Ok(match sale(seller, add).await? {
            Ok(sale) => self.add(seller.owner, seller.is_guest, &sale),
            Err(refused) => Err(refused),
        })
    }

    /// The same product counts up. The same Offer takes its terms and Listing as they are now, in the
    /// line it has.
    fn add(&mut self, owner: &str, is_guest: bool, sale: &Sale) -> Done {
        let Some(line) = self.list.same(sale) else {
            if is_guest && self.list.lines.len() >= MOST_GUEST_LINES {
                return Err(FULL.into());
            }
            let id = create_id("sll");
            let event = self.list.add(owner, &id, sale)?;
            self.take(event);
            return Ok((id, "added"));
        };
        let id = line.get("lineId").and_then(Value::as_str);
        let id = id.unwrap_or_default().to_owned();
        if is_product(line) {
            let quantity = quantity(line) + sale.terms.quantity;
            let event = self.list.count(&id, quantity)?;
            self.take(event);
        } else if !sale.terms.are_of(line) {
            let removed = self.list.remove(&id)?;
            let mut without = self.list.clone();
            without.lines.retain(|line| line["lineId"] != *id);
            let added = without.add(owner, &id, sale)?;
            self.take(removed);
            self.take(added);
        }
        Ok((id, "merged"))
    }
}

/// `normalizeInput`: the product with the words the Catalog has for it, and the terms of its Offer.
async fn sale(seller: &Buyer<'_>, add: &Add) -> Result<Result<Sale, Refused>, Failed> {
    let items = all(seller.db, ITEM, &[Bind::Text(&add.item)]).await?;
    let Some(item) = items.first() else {
        return Ok(Err(NO_ITEM.into()));
    };
    let refusals = [INACTIVE, ANOTHER_PRODUCT];
    let product = Product::of(item, &add.item, &add.product, &add.options, refusals);
    let product = match product.map_err(|_| misshapen())? {
        Ok(product) => product,
        Err(refused) => return Ok(Err(refused)),
    };
    let terms = match terms(seller, add, &product.id).await? {
        Ok(terms) => terms,
        Err(refused) => return Ok(Err(refused)),
    };
    Ok(Ok(Sale {
        is_offer: add.is_offer,
        terms,
        item: add.item.clone(),
        product: product.id,
        title: product.title,
        subtitle: product.subtitle,
        options: product.options,
        summary: product.summary,
        is_listed_else: add.is_listed_else,
        minimum: add.minimum.clone(),
    }))
}

/// `selectedOfferTerms`: as Checkout reads them. Whoever names a Listing, a quantity or a price has to
/// name the ones there are now.
async fn terms(
    seller: &Buyer<'_>,
    add: &Add,
    product: &str,
) -> Result<Result<Terms, Refused>, Failed> {
    let offer = trimmed(add.offer.as_deref());
    let listing = trimmed(add.listing.as_deref());
    let (Some(offer), Some(listing), true) = (offer, listing, add.is_offer) else {
        return Ok(Ok(Terms {
            offer: offer.map(str::to_owned),
            listing: listing.map(str::to_owned),
            quantity: add.quantity.unwrap_or_default(),
            ..Terms::default()
        }));
    };
    let Some(row) = offer_match::found(seller.db, seller.owner, offer).await? else {
        return Ok(Err(NO_OFFER.into()));
    };
    let is = |column: &str, text: &str| row.get(column).is_some_and(|said| said == text);
    if !is("catalog_catalog_item_id", &add.item) || !is("product_id", product) {
        return Ok(Err(NO_OFFER.into()));
    }
    let terms = matched(&row)?;
    let is_so = terms.listing.as_deref() == Some(listing)
        && add.quantity.is_none_or(|said| said == terms.quantity)
        && add.offered.is(&terms.offered)
        && add.listed.is(&terms.listed);
    Ok(is_so.then_some(terms).ok_or_else(|| OFFER_CHANGED.into()))
}

fn matched(row: &Row) -> Result<Terms, Failed> {
    let text = |column: &str| crate::text(row, column).map(|text| Some(text.to_owned()));
    let whole = |column: &str| crate::whole(row, column);
    let price = |amount, currency, version| {
        Ok::<_, Failed>(Price {
            amount: text(amount)?,
            currency: text(currency)?,
            version: Some(whole(version)?),
        })
    };
    let buyer_name = row.get("buyer_display_name").ok_or_else(unread)?;
    Ok(Terms {
        offer: text("offer_id")?,
        listing: text("listing_id")?,
        buyer: text("buyer_account_id")?,
        buyer_name: buyer_name.as_str().map(str::to_owned),
        quantity: whole("quantity_requested")? as f64,
        offered: price(
            "price_amount",
            "price_currency_code",
            "offer_stream_version",
        )?,
        listed: price(
            "listing_price_amount",
            "listing_price_currency_code",
            "listing_stream_version",
        )?,
    })
}

impl Said {
    /// Whether each thing that was said is so.
    fn is(&self, price: &Price) -> bool {
        let upper = |code: &Option<String>| code.as_deref().map(str::to_uppercase);
        let version = price.version.map(|version| version as f64);
        (self.amount.is_none() || self.amount == price.amount)
            && (self.currency.is_none() || upper(&self.currency) == upper(&price.currency))
            && (self.version.is_none() || self.version == version)
    }
}

/// `CheckoutCartLineOutcome`
fn outcome(index: usize, command: &Command, done: Done, version: i64) -> Value {
    let (name, about) = match command {
        Command::Add(_) => ("add", None),
        Command::Remove(line) => ("remove", Some(line.as_str())),
    };
    let (outcome, line, status, message) = match &done {
        Ok((line, status)) => ("succeeded", Some(line.as_str()), Some(*status), None),
        Err(refused) => ("error", about, None, Some(short(refused))),
    };
    json!({
        "index": index,
        "command": name,
        "outcome": outcome,
        "lineId": line,
        "status": status,
        "version": version,
        "message": message,
    })
}

#[cfg(test)]
mod tests;
