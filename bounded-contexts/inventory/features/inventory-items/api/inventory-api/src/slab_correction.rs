//! The company, the grade and the certification number of a graded card, corrected: `slab-correction-route.ts`,
//! `slab-correction.ts` and `domain/slab-correction.ts`. They are part of what an item is, so the card moves to a
//! new item in one step, with its cost, its purchase date and its place. Its listings end first, and a draft like the
//! last of them is made after.
//!
//! The item it moves from names the new one, so that asking again goes on where the last try stopped.

use crate::{
    acquired::{self, Acquired},
    adjustments::ADJUSTED,
    certificates, for_ebay,
    mutations::{Adding, Making, Stop, Work, closed, event, text},
    new_items::{Item, NO_AMOUNT, Price, optional},
    not_found,
    receipt_cost::{Cost, unsigned},
    receipts::{self, Last},
    selection,
    stock::{self, UNREADABLE},
    stock_intake::NO_COST,
};
use chase_sets_api_mounts::{Answer, Call, Caller, Commits, Failed, Hosted, coerce, money, rows};
use chase_sets_channels_corrected_slabs as channels;
use chase_sets_event_store::{DbError, Pool, Session, Type, column, create_id};
use chase_sets_inventory_current_item as current;
use chase_sets_inventory_order_reservation_runner::stock::{
    MOST_CORRECTED, Stored, corrected_to, item as item_of, whole,
};
use chase_sets_marketplace_api::for_inventory::{Card, Listed, Listings, Seller, Undone};
use http::StatusCode;
use serde_json::{Value, json};

const FIELDS: [&str; 3] = ["companyOptionId", "gradeOptionId", "certificationNumber"];
/// `maximumText`
const LONGEST: usize = 200;
/// `maximumAppends`
const TRIES: u8 = 3;
const CREATED: &str = "inventory.item.created";

pub const FORBIDDEN: &str = "Forbidden.";
pub const NO_DETAILS: &str = "Choose the grading company and grade again.";

/// `getCatalogItem`, of which this needs no more.
const CARD: &str = "SELECT title, subtitle, product_schema FROM inventory_catalog_items \
    WHERE catalog_item_id = $1";

/// What a seller says a card is.
#[derive(Debug, PartialEq)]
struct Details {
    company: String,
    grade: String,
    number: Option<String>,
}

impl Details {
    /// `parseDetails`
    fn read(body: &Value) -> Option<Self> {
        let fields = closed(body, &FIELDS)?;
        let words = |name: &str| {
            let words = fields.get(name)?.as_str();
            words.filter(|words| words.encode_utf16().count() <= LONGEST)
        };
        let is_numbered = fields
            .get(FIELDS[2])
            .is_some_and(|number| !number.is_null());
        Some(Self {
            company: words(FIELDS[0])?.to_owned(),
            grade: words(FIELDS[1])?.to_owned(),
            number: match is_numbered {
                true => Some(words(FIELDS[2])?.to_owned()),
                false => None,
            },
        })
    }
}

/// An item as its events tell it.
#[derive(Debug)]
struct Loaded {
    id: String,
    version: i64,
    total: i64,
    /// Whether all of its history can be relied on, which only a count of what is held asks.
    is_sound: bool,
    /// The event that made it.
    made: Value,
    /// What its card was before, and what it became.
    earlier: Option<String>,
    later: Option<String>,
}

impl Loaded {
    fn read(events: &[Stored], account: &str, id: &str) -> Result<Option<Self>, Stop> {
        let mut versions = events.iter().zip(1..);
        if !versions.all(|(event, at)| event.version == at) {
            return Err(Failed("an item's events have a gap".into()).into());
        }
        let (mut made, mut total) = (None, Some(0_i64));
        for event in events {
            let data = &event.payload;
            match event.kind.as_str() {
                CREATED => (made, total) = (Some(data), whole(&data["totalQuantity"])),
                ADJUSTED => {
                    let moved = whole(&data["quantityDelta"]);
                    total = total.zip(moved).and_then(|(a, b)| a.checked_add(b));
                }
                "inventory.item.offline-sale-recorded"
                | "inventory.item.stock-authority-claimed" => {}
                _ => return Err(Failed("an item's event that nobody knows".into()).into()),
            }
        }
        let is_theirs = |made: &&Value| made["itemId"] == id && made["accountId"] == account;
        let Some(made) = made.filter(is_theirs) else {
            return Ok(None);
        };
        let first = events.first().map(|event| &event.payload);
        let earlier = first.and_then(|first| first["correctedFromItemId"].as_str());
        Ok(Some(Self {
            id: id.to_owned(),
            version: events.len() as i64,
            total: total.ok_or(Stop::refused(UNREADABLE))?,
            is_sound: matches!(item_of(events, id, account), Ok(Some(_))),
            made: made.clone(),
            earlier: earlier.map(str::to_owned),
            later: corrected_to(events).map(str::to_owned),
        }))
    }

    fn is_graded(&self) -> bool {
        !self.made["gradedCard"].is_null()
    }

    fn card(&self, name: &str) -> Option<&str> {
        self.made["gradedCard"][name].as_str()
    }

    fn says(&self, name: &str) -> Result<&str, Failed> {
        self.made[name].as_str().ok_or_else(rows::unread)
    }

    fn number(&self) -> Option<&str> {
        self.card("certificationNumber")
    }

    fn is(&self, slab: &Slab) -> bool {
        self.made["productId"] == slab.product.id.as_str() && self.number() == slab.number()
    }
}

/// The exact product and slab that a card is to be.
struct Slab {
    product: selection::Product,
    /// As an event tells it.
    card: Value,
}

impl Slab {
    fn number(&self) -> Option<&str> {
        self.card["certificationNumber"].as_str()
    }

    fn company(&self) -> &str {
        self.card["gradingCompany"].as_str().unwrap_or_default()
    }
}

/// What came of a try to move a card.
enum Moved {
    To(String),
    Refused(&'static str),
}

/// What Catalog says of a card.
#[derive(Default)]
struct Known {
    title: Option<String>,
    subtitle: Option<String>,
    schema: Option<Value>,
}

/// Outside the step that moves a card nothing of a database is told as a conflict.
fn failed(error: DbError) -> Stop {
    Stop::Failed(error.into())
}

/// What is thrown in Marketplace, as the host's `errorHandler` tells it.
fn undone(undone: Undone) -> Stop {
    match undone {
        Undone::Refused(why) => Stop::refused(why),
        Undone::Overtaken(why) => Stop::Overtaken(why.into()),
        Undone::Unconfirmed(why) => Stop::Failed(Failed(why)),
        Undone::Failed(failed) => Stop::Failed(failed),
    }
}

async fn load(session: &mut Session, whose: &Caller, id: &str) -> Result<Option<Loaded>, Stop> {
    let events = current::history(session, &whose.tenant_id, id).await;
    let events = events.map_err(|error| match error {
        current::Error::Database(error) => failed(error),
        current::Error::History => Stop::Failed(rows::unread()),
    })?;
    Loaded::read(&events, &whose.account_id, id)
}

/// The items a card was before, the latest first.
async fn earlier(
    session: &mut Session,
    whose: &Caller,
    item: &Loaded,
) -> Result<Vec<String>, Stop> {
    let mut found = Vec::new();
    let mut next = item.earlier.clone();
    while let Some(id) = next.filter(|_| found.len() < MOST_CORRECTED) {
        let before = load(session, whose, &id).await?;
        next = before.and_then(|before| before.earlier);
        found.push(id);
    }
    Ok(found)
}

/// How many of an item are kept for somebody: `loadAuthoritativeInventoryStockSnapshot`.
async fn held(session: &mut Session, whose: &Caller, item: &Loaded) -> Result<i64, Stop> {
    let held = current::held(session, &whose.tenant_id, &whose.account_id, &item.id).await;
    let held = match held {
        Err(current::Error::Database(error)) => return Err(failed(error)),
        held => held.ok().filter(|held| *held <= item.total),
    };
    let held = held.filter(|_| item.is_sound);
    held.ok_or(Stop::refused(UNREADABLE))
}

/// Why a card's details can't be changed, as far as Inventory knows.
async fn refusal(
    session: &mut Session,
    whose: &Caller,
    item: &Loaded,
) -> Result<Option<&'static str>, Stop> {
    Ok(match item.total {
        _ if !item.is_graded() => Some("not-graded"),
        0 if item.later.is_some() => Some("already-corrected"),
        0 => Some("none-in-stock"),
        2.. => Some("several"),
        _ => (held(session, whose, item).await? > 0).then_some("held"),
    })
}

async fn known(session: &mut Session, item: &Loaded) -> Result<Known, Stop> {
    let card = item.says("catalogItemId")?;
    let rows = session.query(CARD, &[text(&card)]).await.map_err(failed)?;
    let Some(row) = rows.first() else {
        return Ok(Known::default());
    };
    let schema: Option<Value> = column(row, 2).map_err(failed)?;
    Ok(Known {
        title: column(row, 0).map_err(failed)?,
        subtitle: column(row, 1).map_err(failed)?,
        schema: schema.filter(crate::is_object),
    })
}

fn choices(item: &Loaded, schema: Option<&Value>) -> Result<Vec<selection::Slab>, Failed> {
    let chosen = selection::stored(item.made.get("selectedOptions"));
    let slabs = selection::slabs(item.says("catalogItemId")?, schema, &chosen);
    slabs.map_err(|_| rows::unread())
}

/// The slab these details make of the same card, or none when it can't be one.
async fn identify(
    session: &mut Session,
    item: &Loaded,
    asked: &Details,
) -> Result<Option<Slab>, Stop> {
    let known = known(session, item).await?;
    let choices = choices(item, known.schema.as_ref())?;
    let mut choices = choices.into_iter();
    let choice = choices.find(|choice| {
        choice.company_option == asked.company.as_str()
            && choice.grade_option == asked.grade.as_str()
    });
    Ok(choice.map(|choice| Slab {
        card: json!({
            "gradingCompany": choice.company,
            "grade": choice.grade,
            "certificationNumber": optional(asked.number.as_deref()),
            "population": null,
            "conditionDescriptors": [],
        }),
        product: choice.product,
    }))
}

/// `certificateIsFree`. What the stock list shows is enough here: storing the item asks once more.
async fn is_free(
    session: &mut Session,
    account: &str,
    item: &Loaded,
    slab: &Slab,
) -> Result<bool, Stop> {
    let number = slab.number();
    let Some(number) = number.filter(|number| certificates::names_one_card(number)) else {
        return Ok(true);
    };
    let had = channels::comparable(item.number().unwrap_or_default());
    if had == channels::comparable(number) && item.card("gradingCompany") == Some(slab.company()) {
        return Ok(true);
    }
    let numbers = vec![number];
    let of = [text(&account), (&numbers as _, Type::TEXT_ARRAY)];
    let known = session.query(for_ebay::KNOWN, &of).await;
    let company = slab.company().to_uppercase();
    for row in &known.map_err(failed)? {
        let theirs: String = column(row, 0).map_err(failed)?;
        if theirs.to_uppercase() == company {
            return Ok(false);
        }
    }
    Ok(true)
}

/// What a card brings along: `carriedReceipt`.
#[derive(Debug, PartialEq)]
struct Carried {
    price: Option<Price>,
    cost: Cost,
    acquired: Acquired,
    /// Who said when it was bought.
    source: Option<Value>,
}

impl Carried {
    fn of(last: &Last) -> Result<Self, Stop> {
        let said = |name: &str| last.event.get(name).and_then(Value::as_str);
        let (price, cost) = match &last.receipt {
            Some(receipt) => Self::cost(receipt)?,
            // An item from before receipts has its cost beside the quantity.
            None => match ["acquisitionCostAmount", "acquisitionCostCurrencyCode"].map(said) {
                [Some(amount), Some(currency)] => {
                    paid(unsigned(amount).ok_or(Stop::refused(NO_AMOUNT))?, currency)
                }
                _ => (None, Cost::Unknown),
            },
        };
        let occurrence = last.event.get("acquisitionOccurrence");
        let occurrence = occurrence.filter(|occurrence| occurrence["kind"] != "unknown");
        let at = occurrence.map(|occurrence| occurrence["occurredAt"].as_str());
        let at = at.map(|at| at.ok_or_else(rows::unread)).transpose()?;
        Ok(Self {
            price,
            cost,
            acquired: Acquired::read(at)?,
            source: occurrence.map(|occurrence| occurrence["source"].clone()),
        })
    }

    fn cost(receipt: &Value) -> Result<(Option<Price>, Cost), Stop> {
        let lots = receipt["allocation"].as_array();
        let cents = lots.and_then(|lots| lots.last()?["unitCents"].as_str());
        let cents = cents.and_then(|cents| cents.parse::<i64>().ok());
        let (Some(cents), Some(currency)) = (cents, receipt["currencyCode"].as_str()) else {
            return Ok((None, Cost::Unknown));
        };
        let (status, estimate) = (&receipt["status"], &receipt["estimate"]);
        let cost = if status == "unknown" {
            return Ok((None, Cost::Unknown));
        } else if estimate.is_object() {
            json!({
                "kind": estimate["preset"],
                "marketUnitAmount": estimate["marketUnitAmount"],
                "rateBps": estimate["rateBps"],
                "deductionCents": estimate["deductionCents"],
            })
        } else if status == "actual" && cents >= 0 {
            return Ok(paid(cents, currency));
        } else {
            json!({ "kind": status, "currencyCode": currency, "totalAmount": money::amount(cents) })
        };
        let cost = Cost::read(&cost).ok_or(Stop::refused(NO_COST))?;
        Ok((None, cost))
    }
}

fn paid(cents: i64, currency: &str) -> (Option<Price>, Cost) {
    let currency = currency.to_owned();
    let cost = Cost::Unit {
        currency: currency.clone(),
        cents,
    };
    (Some(Price { cents, currency }), cost)
}

/// `move`: one card leaves the item and comes into a new one, together or not at all.
async fn move_to(
    work: &mut Work<'_>,
    whose: &Caller,
    id: &str,
    slab: &Slab,
    to: &str,
) -> Result<Moved, Stop> {
    let account = whose.account_id.as_str();
    let Some(item) = load(work.session(), whose, id).await? else {
        return Ok(Moved::Refused("none-in-stock"));
    };
    if let Some(later) = item.later {
        return Ok(Moved::To(later));
    }
    let held = held(work.session(), whose, &item).await?;
    match item.total {
        1 if held > 0 => return Ok(Moved::Refused("held")),
        1 => {}
        0 => return Ok(Moved::Refused("none-in-stock")),
        _ => return Ok(Moved::Refused("several")),
    }
    let last = receipts::last(work, account, id).await?;
    let carried = Carried::of(&last)?;
    let card = item.says("catalogItemId")?;
    let place = item.says("storageLocationId")?;
    let new = Item::untold(
        [card, place],
        &slab.product,
        &slab.card,
        1,
        &carried.acquired,
    )
    .bought(carried.price.as_ref(), Some(&carried.cost));
    let mut made = new.payload(account, to, acquired::clock()?)?;
    if let Some(source) = carried.source {
        made["acquisitionOccurrence"]["source"] = source;
    }
    made["correctedFromItemId"] = id.into();
    if let Some([receipt, entry]) = last.entry {
        made["correctedFromReceipt"] = json!({ "receiptId": receipt, "entryId": entry });
    }
    let named = ["gradingCompany", "grade", "certificationNumber"];
    let named = named.map(|name| slab.card[name].as_str().filter(|word| !word.is_empty()));
    let left = json!({
        "itemId": id,
        "quantityDelta": -1,
        "reason": "Card details corrected",
        "reasonCode": "correction",
        "note": named.into_iter().flatten().collect::<Vec<_>>().join(" "),
        "sourceRef": null,
        "correctedToItemId": to,
    });
    stock::close_all(work, account, &[id, to]).await?;
    certificates::claim_from(work, account, to, &made["gradedCard"], Some(id)).await?;
    let adding = |stream, version, events| Adding {
        stream,
        version,
        events,
    };
    work.append_all(&[
        adding(stock::stream(id), item.version, vec![event(ADJUSTED, left)]),
        adding(stock::stream(to), 0, vec![event(CREATED, made)]),
        // No event: a cost changed since it was read stops the move, which then carries the new one.
        adding(receipts::correction_stream(id), last.corrections, vec![]),
    ])
    .await?;
    Ok(Moved::To(to.to_owned()))
}

fn refused(reason: &str) -> Value {
    json!({ "outcome": "refused", "reason": reason })
}

fn listed(listed: &Listed) -> Value {
    json!({ "listingId": listed.id, "unfinished": listed.is_unfinished })
}

/// The corrections of graded cards, which take the database of every context that knows of a card for sale.
pub struct Corrections {
    db: Pool,
    /// Where the requests are that may rest on a seller's stock.
    consumer: Pool,
    channels: Pool,
    listings: Listings,
}

impl Corrections {
    /// # Panics
    /// When the host has not every database this reads, as [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(crate::NAME),
            consumer: hosted.database(crate::routes::MARKETPLACE),
            channels: hosted.database(crate::routes::CHANNELS),
            listings: Listings::new(hosted),
        }
    }

    async fn session(&self) -> Result<Session, Stop> {
        self.db.session().await.map_err(failed)
    }

    /// `GET /items/{id}/slab-correction`
    pub async fn view(&self, whose: &Caller, id: &str) -> Result<Answer, Failed> {
        told(self.viewed(whose, id).await)
    }

    /// `POST /items/{id}/slab-correction`
    pub async fn correct(&self, call: Call, id: &str) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        if let Some(barred) = barred(&caller) {
            return Ok(barred);
        }
        let body = match call.body.read().await {
            Ok(body) => coerce::parse(&body),
            // One that is too large is told as such.
            Err(unread) if unread.status == StatusCode::PAYLOAD_TOO_LARGE => return Ok(unread),
            Err(_) => None,
        };
        let Some(asked) = body.as_ref().and_then(Details::read) else {
            return Ok(crate::refused(NO_DETAILS));
        };
        let by = Seller {
            caller: &caller,
            trace: call.trace,
            commits: call.commits,
        };
        told(self.corrected(&by, id, &asked).await)
    }

    /// `POST /items/{id}/slab-correction/draft`
    pub async fn draft(&self, call: Call, id: &str) -> Result<Answer, Failed> {
        let caller = call.signed_in()?.clone();
        if let Some(barred) = barred(&caller) {
            return Ok(barred);
        }
        let by = Seller {
            caller: &caller,
            trace: call.trace,
            commits: call.commits,
        };
        let made = self.remade(&by, id).await;
        told(made.map(|made| made.as_ref().map(listed)))
    }

    /// `readSlabCorrection`
    async fn viewed(&self, whose: &Caller, id: &str) -> Result<Option<Value>, Stop> {
        let mut session = self.session().await?;
        let item = load(&mut session, whose, id).await?;
        let Some(item) = item.filter(Loaded::is_graded) else {
            return Ok(None);
        };
        let known = known(&mut session, &item).await?;
        let earlier = earlier(&mut session, whose, &item).await?;
        let refusal = refusal(&mut session, whose, &item).await?;
        // No connection is kept while other contexts are asked.
        drop(session);
        let account = whose.account_id.as_str();
        let card = Card {
            item: id,
            earlier: &earlier,
        };
        let listing = self.listings.read(account, card).await?;
        let is_behind = !earlier.is_empty()
            && channels::is_behind(&self.channels, account, &earlier)
                .await
                .map_err(failed)?;
        let card = channels::Card {
            account,
            item: id,
            numbers: &[item.number()],
        };
        let elsewhere = channels::read(&self.channels, card).await.map_err(failed)?;
        let choices = choices(&item, known.schema.as_ref())?;
        let choices = choices.iter().map(|choice| {
            json!({
                "companyOptionId": choice.company_option,
                "company": choice.company,
                "gradeOptionId": choice.grade_option,
                "grade": choice.grade,
                "current": item.made["productId"] == choice.product.id.as_str(),
            })
        });
        let listing = Listed {
            is_unfinished: item.total > 0 && (listing.is_unfinished || is_behind),
            ..listing
        };
        Ok(Some(json!({
            "title": known.title,
            "subtitle": known.subtitle,
            "company": item.card("gradingCompany"),
            "grade": item.card("grade"),
            "certificationNumber": item.number(),
            "choices": choices.collect::<Vec<_>>(),
            "refusal": refusal.or(elsewhere.refusal),
            "earlierItemId": item.earlier,
            "laterItemId": item.later,
            "listing": listed(&listing),
            "channels": {
                "ownListing": elsewhere.is_own_listing,
                "ebayConnectionId": elsewhere.connection,
            },
        })))
    }

    /// `correctSlab`
    async fn corrected(
        &self,
        by: &Seller<'_>,
        id: &str,
        asked: &Details,
    ) -> Result<Option<Value>, Stop> {
        let (whose, account) = (by.caller, by.caller.account_id.as_str());
        let mut session = self.session().await?;
        let Some(item) = load(&mut session, whose, id).await? else {
            return Ok(None);
        };
        if !item.is_graded() {
            return Ok(Some(refused("not-graded")));
        }
        let slab = identify(&mut session, &item, asked).await?;
        if let Some(later) = &item.later {
            drop(session);
            return self.became(by, later, slab.as_ref()).await.map(Some);
        }
        // All of this is asked before a listing is touched, and again in the step that moves the card.
        if let Some(reason) = refusal(&mut session, whose, &item).await? {
            return Ok(Some(refused(reason)));
        }
        let Some(slab) = slab else {
            return Ok(Some(refused("card")));
        };
        if item.is(&slab) {
            return Ok(Some(refused("unchanged")));
        }
        if !is_free(&mut session, account, &item, &slab).await? {
            return Ok(Some(refused("certificate")));
        }
        drop(session);
        let card = channels::Card {
            account,
            item: id,
            numbers: &[item.number(), slab.number()],
        };
        let elsewhere = channels::read(&self.channels, card).await.map_err(failed)?;
        if let Some(reason) = elsewhere.refusal {
            return Ok(Some(refused(reason)));
        }
        let withdrawn = self.listings.withdraw(by, id).await.map_err(undone)?;
        let to = create_id("inv");
        let prepared = channels::prepare(&self.channels, card, &to, &withdrawn).await;
        let moved = match prepared.map_err(failed)? {
            // The same correction sent twice at once may have moved it by now.
            Some(reason) => self.moved_or(whose, id, reason).await?,
            None => self.moved(by, id, &slab, &to).await?,
        };
        Ok(Some(match moved {
            Moved::To(later) => self.became(by, &later, Some(&slab)).await?,
            Moved::Refused(reason) => refused(reason),
        }))
    }

    /// Where the card is, if it has moved after all.
    async fn moved_or(
        &self,
        whose: &Caller,
        id: &str,
        reason: &'static str,
    ) -> Result<Moved, Stop> {
        let item = load(&mut self.session().await?, whose, id).await?;
        let later = item.and_then(|item| item.later);
        Ok(later.map_or(Moved::Refused(reason), Moved::To))
    }

    /// `moveOnce`
    async fn moved(&self, by: &Seller<'_>, id: &str, slab: &Slab, to: &str) -> Result<Moved, Stop> {
        let dbs = [&self.db, &self.consumer];
        // The answer names what became of the listings, and not the move.
        let unnamed = Commits::default();
        let mut tries = TRIES;
        loop {
            tries -= 1;
            let trace = by.trace.clone();
            let mut making = Making::new(dbs, by.caller, trace, None, &unnamed, 0);
            let done = async {
                loop {
                    let mut work = making.begin().await?;
                    let done = move_to(&mut work, by.caller, id, slab, to).await;
                    if let Some(done) = making.finish(work, done).await? {
                        return Ok::<_, Stop>(done);
                    }
                }
            };
            match done.await {
                // The same correction sent twice at once finds its own number in use by the item it just made.
                Err(Stop::Refused(why)) if is_taken(&why, slab) => {
                    return self.moved_or(by.caller, id, "certificate").await;
                }
                // A hold, a sale or another correction came first, or nobody knows. What the item is now decides.
                Err(Stop::Overtaken(_) | Stop::Unconfirmed(_)) if tries > 0 => {}
                done => return done,
            }
        }
    }

    /// What the card became, when that is what was asked for. Another correction may have come first.
    async fn became(
        &self,
        by: &Seller<'_>,
        later: &str,
        slab: Option<&Slab>,
    ) -> Result<Value, Stop> {
        let item = load(&mut self.session().await?, by.caller, later).await?;
        let is_asked = item.zip(slab).is_some_and(|(item, slab)| item.is(slab));
        if !is_asked {
            let mut told = refused("already-corrected");
            told["itemId"] = later.into();
            return Ok(told);
        }
        // The card has moved whatever happens here, and every step can be asked for again.
        let listing = self.follow(by, later).await.unwrap_or_else(|stop| {
            tracing::warn!(item = later, why = ?stop, "a corrected card still needs its draft listing");
            Listed {
                id: None,
                is_unfinished: true,
            }
        });
        Ok(json!({ "outcome": "corrected", "itemId": later, "listing": listed(&listing) }))
    }

    /// `remakeSlabDraft`
    async fn remade(&self, by: &Seller<'_>, id: &str) -> Result<Option<Listed>, Stop> {
        let item = load(&mut self.session().await?, by.caller, id).await?;
        if item.is_some_and(|item| item.is_graded() && item.total >= 1) {
            self.follow(by, id).await.map(Some)
        } else {
            Ok(None)
        }
    }

    async fn follow(&self, by: &Seller<'_>, id: &str) -> Result<Listed, Stop> {
        let mut session = self.session().await?;
        let item = load(&mut session, by.caller, id).await?;
        // Corrected again since: what is left belongs to the later item.
        let Some(item) = item.filter(|item| item.later.is_none()) else {
            return Ok(Listed::default());
        };
        let earlier = earlier(&mut session, by.caller, &item).await?;
        drop(session);
        let account = &by.caller.account_id;
        let is_behind = !earlier.is_empty()
            && channels::move_added(&self.channels, account, id, &earlier)
                .await
                .map_err(failed)?;
        let card = Card {
            item: id,
            earlier: &earlier,
        };
        let listing = self.listings.remake(by, card).await.map_err(undone)?;
        Ok(Listed {
            is_unfinished: listing.is_unfinished || is_behind,
            ..listing
        })
    }
}

fn told(view: Result<Option<Value>, Stop>) -> Result<Answer, Failed> {
    match view {
        Ok(Some(view)) => Ok(Answer::ok(view)),
        Ok(None) => Ok(not_found(stock::NOT_FOUND)),
        Err(stop) => stop.answer(),
    }
}

/// Correcting a card also ends its listings and makes a new draft.
fn barred(caller: &Caller) -> Option<Answer> {
    let may = caller.may("listings.manage");
    (!may).then(|| Answer::error(StatusCode::FORBIDDEN, "authorization_forbidden", FORBIDDEN))
}

/// `CertificateInUseError`
fn is_taken(why: &str, slab: &Slab) -> bool {
    let number = slab.number().unwrap_or_default();
    why == certificates::UNREADABLE || certificates::is_in_use(why, number)
}

#[cfg(test)]
mod tests;
