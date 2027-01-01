//! A new listing of an item in stock: `POST /account/listings` of `route.ts`, and `createListing` and
//! `createListingFromInventorySnapshot` of `runtime.ts` behind it. A page sends it as a form, with its photos
//! if it has any.
//!
//! A listing is made once for its name. Its creation is stored together with what the item's own stream says of
//! its listings, so none is missed when the item's stock is given out.

use crate::{
    NAME, Row,
    attempts::is_id,
    changes::{Maker, currency, fields, is_closed, text_of},
    commands::{self, Misnamed, Name},
    counted, evidence, listing,
    listing_changes::{Limits, Refused, Stop, answered, closing, kept, limits, misfit, number},
    listing_photo_files::{Adding, LARGEST_FORM, LARGEST_WORDS, Photos, Sent, busy, read},
    listing_snapshot::{self as snapshot, Snapshot},
    listing_state,
    listing_stock::{Shelf, anonymous, cap, lock, quoted},
    previews::Terms,
    streams, supply, text,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, body_length, coerce,
    form::Form,
    money,
    rows::{self, Bind},
};
use chase_sets_event_store::{AppendIdentified, Expected, Pool, Stored, now, room};
use chase_sets_inventory_current_item as inventory;
use chase_sets_marketplace_inventory_supply_runner::{listing::STREAM, policy};
use chase_sets_marketplace_listing_command_runner::{
    Creation, Decision, Described, Outcome,
    attempt::{self, Attempt, CREATE},
    create::{self, CREATED, SCOPE, Supply, UNQUOTED},
};
use chase_sets_projection_runner::{Fact, js};
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

/// How often a listing is decided anew because the item's listings changed.
const TRIES: usize = 5;

/// Why a listing that has the id by now is not the one asked for.
const CHANGED: &str = "Listing creation identity or publication scope changed.";

const FIELDS: [&str; 13] = [
    "inventoryItemId",
    "priceAmount",
    "priceCurrencyCode",
    "quantityCap",
    "maxUnitsPerOrder",
    "maxUnitsPerDay",
    "maxUnitsPerCustomerAccount",
    "purchaseLimits",
    "inventorySnapshot",
    "listingIdOverride",
    "publicationScope",
    "idempotencyKey",
    "requestHash",
];

/// Those a form has. It names its limits by themselves and has the photos beside them.
const IN_FORM: [&str; 14] = [
    "inventoryItemId",
    "priceAmount",
    "priceCurrencyCode",
    "quantityCap",
    "maxUnitsPerOrder",
    "maxUnitsPerDay",
    "maxUnitsPerCustomerAccount",
    "inventorySnapshot",
    "listingIdOverride",
    "evidence",
    "listingPhotoAltText",
    "publicationScope",
    "idempotencyKey",
    "requestHash",
];
/// Those of them that a form may leave empty to say nothing.
const LEFT_OUT: [&str; 3] = ["publicationScope", "idempotencyKey", "requestHash"];

/// `upsertBatchInventorySnapshot`: where an item is kept, and then the item. Neither changes what another account
/// has under the same id. A place keeps what Inventory's own events said of it, because what was read can be older.
/// The item's row takes how many there are with the version of its history they were read
/// at, and only over an older one: the projection then adds what comes later, and nothing counts twice.
const PLACED: &str = "INSERT INTO marketplace_supply_locations ( \
    storage_location_id, account_id, name, ship_from_code, ship_from_address, is_archived, last_stream_version, updated_at \
    ) VALUES ($1, $2, $3, $4, $5::text::jsonb, false, 0, now()) \
    ON CONFLICT (storage_location_id) DO UPDATE SET \
    name = CASE WHEN marketplace_supply_locations.last_stream_version > 0 \
        THEN marketplace_supply_locations.name ELSE EXCLUDED.name END, \
    ship_from_code = CASE WHEN marketplace_supply_locations.last_stream_version > 0 \
        THEN marketplace_supply_locations.ship_from_code ELSE EXCLUDED.ship_from_code END, \
    ship_from_address = CASE WHEN marketplace_supply_locations.last_stream_version > 0 \
        THEN marketplace_supply_locations.ship_from_address ELSE EXCLUDED.ship_from_address END, \
    is_archived = CASE WHEN marketplace_supply_locations.last_stream_version > 0 \
        THEN marketplace_supply_locations.is_archived ELSE false END, \
    last_stream_version = COALESCE(marketplace_supply_locations.last_stream_version, 0), \
    updated_at = CASE WHEN marketplace_supply_locations.last_stream_version > 0 \
        THEN marketplace_supply_locations.updated_at ELSE EXCLUDED.updated_at END \
    WHERE marketplace_supply_locations.account_id = EXCLUDED.account_id \
    RETURNING storage_location_id";
const STOCKED: &str = "INSERT INTO marketplace_supply_items ( \
    item_id, account_id, catalog_catalog_item_id, product_id, selected_options, graded_card, \
    storage_location_id, total_quantity, acquisition_cost_amount, acquisition_cost_currency_code, \
    last_stream_version, updated_at \
    ) VALUES ($1, $2, $3, $4, $5::text::jsonb, $6::text::jsonb, $7, $8, $9::text::numeric, $10, $11, now()) \
    ON CONFLICT (item_id) DO UPDATE SET \
    catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id, product_id = EXCLUDED.product_id, \
    selected_options = EXCLUDED.selected_options, graded_card = EXCLUDED.graded_card, \
    storage_location_id = EXCLUDED.storage_location_id, total_quantity = EXCLUDED.total_quantity, \
    acquisition_cost_amount = EXCLUDED.acquisition_cost_amount, \
    acquisition_cost_currency_code = EXCLUDED.acquisition_cost_currency_code, \
    last_stream_version = EXCLUDED.last_stream_version, updated_at = EXCLUDED.updated_at \
    WHERE marketplace_supply_items.account_id = EXCLUDED.account_id \
        AND marketplace_supply_items.last_stream_version < EXCLUDED.last_stream_version \
    RETURNING item_id";
const OWNED: &str =
    "SELECT item_id FROM marketplace_supply_items WHERE item_id = $1 AND account_id = $2";

/// Where a listing's terms and its item are looked up.
pub struct Sources<'a> {
    pub terms: &'a Terms,
    /// What Inventory records.
    pub stock: &'a Pool,
}

/// What its caller asks for.
#[derive(Debug, PartialEq)]
struct Asked {
    item: String,
    /// What the page showed of the item.
    shown: Option<Snapshot>,
    price: String,
    currency: String,
    /// None for all there is in stock, now and later.
    cap: Option<f64>,
    limits: Limits,
    /// Whether it is on sale here, and not only elsewhere.
    is_native: bool,
    /// The id it has to have.
    named: Option<String>,
}

pub async fn create(
    db: &Pool,
    of: Sources<'_>,
    maker: &Maker,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    answered(made(db, of, maker, headers, &body).await)
}

/// The same for a form, whose content type is `kind`. Where this host has no room for it, or nothing that makes
/// photos, the TypeScript API answers instead, and nothing was stored then.
pub async fn sent(
    db: &Pool,
    of: Sources<'_>,
    maker: &Maker,
    photos: &Photos,
    headers: &HeaderMap,
    kind: &str,
    body: Body,
) -> Result<Answer, Failed> {
    room::changes_only_databases();
    // Without a program for its photos only a form that can be one without any is worth its room.
    let most = match photos.is_open() {
        true => LARGEST_FORM,
        false => LARGEST_WORDS,
    };
    if body_length(headers).is_none_or(|length| length > most) {
        return Ok(Answer::relayed());
    }
    let form = match body.read_files(most).await {
        Ok(Some(form)) => form,
        Ok(None) => return Ok(Answer::relayed()),
        Err(refused) => return Ok(refused),
    };
    let Some(form) = read(kind, &form)? else {
        return Ok(Answer::relayed());
    };
    let Some(body) = said(&form) else {
        return answered(Err(Refused::Field.into()));
    };
    let sent = Sent::all(&form);
    if !sent.is_empty() && !photos.is_open() {
        return Ok(Answer::relayed());
    }
    let made = with_photos(db, of, maker, headers, &body, Some((photos, &sent))).await;
    answered(made.map_err(|stop| match stop {
        // It is asked of nobody else once the item as the page showed it is stored.
        Stop::Told(answer) if answer.is_relayed() && !room::left_nothing() => Stop::Told(busy()),
        stop => stop,
    }))
}

/// What a form says beside its photos, as a body has it. None for one with a field it does not know.
fn said(form: &Form<'_>) -> Option<Value> {
    if !form.names().all(|name| IN_FORM.contains(&name)) {
        return None;
    }
    let names = IN_FORM.into_iter();
    let names = names.filter(|name| !matches!(*name, "evidence" | "listingPhotoAltText"));
    let said = names.map(|name| (name, form.text(name)));
    let said = said.filter(|(name, text)| !text.is_empty() || !LEFT_OUT.contains(name));
    Some(
        said.map(|(name, text)| (name.to_owned(), Value::from(text)))
            .collect(),
    )
}

/// The same for a body that was read. The events of the change are recorded for its answer.
pub async fn made(
    db: &Pool,
    of: Sources<'_>,
    maker: &Maker,
    headers: &HeaderMap,
    body: &Value,
) -> Result<Answer, Stop> {
    with_photos(db, of, maker, headers, body, None).await
}

async fn with_photos(
    db: &Pool,
    of: Sources<'_>,
    maker: &Maker,
    headers: &HeaderMap,
    body: &Value,
    photos: Option<(&Photos, &[Sent<'_>])>,
) -> Result<Answer, Stop> {
    let (asked, name) = Asked::read(headers, body)?;
    let account = maker.account();
    let request = asked.request();
    let attempt = Attempt::listing(&CREATE, account, &name.key, &asked.item, &request);
    let attempt = attempt.ok_or(Refused::Address)?;
    name.is_of(&attempt)?;
    let id = match &asked.named {
        Some(id) => id.clone(),
        None => attempt::listing_id(account, &name.key),
    };
    let stream = format!("{STREAM}{id}");
    let new = New {
        db,
        of,
        maker,
        asked: &asked,
        id: &id,
        stream: &stream,
    };
    let begun = commands::begun(db, account, &name.key, &asked.item, &attempt, &stream);
    let (history, earlier) = begun.await?;
    if let Some(last) = earlier {
        return new.repeated(&history.facts, last);
    }
    let photos = photos.filter(|(_, sent)| !sent.is_empty());
    let mut adding = photos.and_then(|(photos, sent)| Adding::new(db, maker, photos, &id, sent));
    let first = new.first(&attempt, adding.as_mut()).await;
    if let Some(adding) = adding {
        adding.end().await;
    }
    match first {
        Ok(answer) => Ok(answer),
        // Another send of it may have been first, or this one after all.
        Err(stop) => match commands::stored_after_all(db, &stream, &attempt).await {
            Some(last) => new.repeated(&new.facts().await?, last),
            None => Err(stop),
        },
    }
}

impl Asked {
    /// The request and its name. What is wrong first is told first.
    fn read<'a>(headers: &'a HeaderMap, body: &'a Value) -> Result<(Self, Name<'a>), Stop> {
        let own = &body["purchaseLimits"];
        if !is_closed(body, &FIELDS) || !is_closed(own, &FIELDS[4..7]) {
            return Err(Refused::Field.into());
        }
        if currency(body.get("priceCurrencyCode")).is_none() {
            return Err(Refused::Currency.into());
        }
        let is_native = match body.get("publicationScope") {
            None => true,
            Some(scope) if scope == "native" => true,
            Some(scope) if scope == "channel-only" => false,
            _ => return Err(Refused::Field.into()),
        };
        let price = body.get("priceAmount");
        if !is_native && !price.is_some_and(Value::is_string) {
            return Err(Refused::Rejected.into());
        }
        let shown = snapshot::read(body)?;
        let name = Name::read(headers, body)?;
        let item = match &shown {
            Some(shown) => Some(shown.item.as_str()),
            None => typed(body.get("inventoryItemId"), "inv_"),
        };
        let item = item.filter(|item| is_id(item));
        let item = item.ok_or(Refused::Address)?.to_owned();
        let price = coerce::text(price).ok_or_else(|| Failed("a price has no text".into()))?;
        let given = |name: &str| {
            let given = body.get(name);
            given.filter(|given| !given.is_null() && **given != "")
        };
        let cap = given("quantityCap").map(|cap| {
            let number = coerce::number(cap);
            number.ok_or_else(|| Failed("a quantity has no number".into()))
        });
        let cap = cap.transpose()?;
        let limits = limits(body)?;
        let named = match given("listingIdOverride") {
            None => None,
            given => {
                let id = typed(given, "lst_").filter(|id| id.len() > 4 && is_id(id));
                Some(id.ok_or(Refused::Address)?.to_owned())
            }
        };
        let currency = text_of(body, "priceCurrencyCode").unwrap_or_default();
        let asked = Self {
            item,
            shown,
            price,
            currency: currency.into(),
            cap,
            limits,
            is_native,
            named,
        };
        Ok((asked, name))
    }

    /// `marketplaceListingCanonicalRequest`. What a page showed of the item is no part of it.
    fn request(&self) -> Value {
        json!({
            "inventoryItemId": self.item,
            "listingIdOverride": self.named,
            "publicationScope": if self.is_native { "native" } else { "channel-only" },
            "priceAmount": attempt::shortest(&self.price),
            "priceCurrencyCode": self.currency,
            "quantityCap": number(self.cap),
            "purchaseLimits": kept(&self.limits),
        })
    }

    /// What is stored of a listing `id` that offers `units` of the item.
    fn decide(&self, account: &str, id: &str, units: f64, of: &Known) -> Result<Value, Stop> {
        let cap = cap(units)?;
        // An amount that is none is refused where nothing at all is.
        let amount = money::cents(js::trim(&self.price)).unwrap_or_default();
        let creation = Creation {
            listing: id.into(),
            item: self.item.clone(),
            amount: money::amount(amount.max(0)),
            currency: self.currency.clone(),
            cap,
        };
        let (supply, described) = (&of.supply, &of.described);
        let made = match (&of.quote, &of.evidence) {
            (Some(quote), Some(evidence)) => {
                let mut lock = lock(quote).ok_or(Refused::Rejected)?;
                lock["unitCount"] = cap.into();
                create::created(&creation, account, supply, described, &lock, evidence)
            }
            // One that is only on sale elsewhere does not follow the stock.
            _ if self.cap.is_none() => return Err(Refused::Rejected.into()),
            (_, evidence) => {
                let formats = evidence.as_ref().map(|evidence| &evidence.certificates[..]);
                let formats = formats.unwrap_or_default();
                create::referred(&creation, account, supply, described, formats)
            }
        };
        let mut payload = made.map_err(|why| match why {
            Decision::Unknown if !create::is_placed(supply) => Refused::Unplaced.into(),
            why => undecided(why),
        })?;
        if let Some(why) = misfit(&self.limits, cap) {
            return Err(Refused::Rejected.because(why));
        }
        payload["purchaseLimits"] = kept(&self.limits);
        payload["evidence"] = of.photos.clone().into();
        if self.cap.is_none() {
            payload["followsStock"] = true.into();
        }
        Ok(payload)
    }
}

/// `parseTypedIdBoundary`
fn typed<'a>(given: Option<&'a Value>, prefix: &str) -> Option<&'a str> {
    let id = js::trim(given?.as_str()?);
    id.starts_with(prefix).then_some(id)
}

/// What a listing nobody can make is refused as.
fn undecided(decision: Decision) -> Stop {
    let why = match &decision {
        Decision::Refused(why) => why.clone(),
        _ => String::new(),
    };
    match Outcome::from(decision) {
        Outcome::Refused("certification-number-invalid") => Refused::Certificate.because(why),
        Outcome::Refused("command-rejected") => Refused::Rejected.because(why),
        _ => Failed("a new listing could not be decided".into()).into(),
    }
}

/// What is known of the item, and what a listing of it is asked for now.
struct Known {
    supply: Supply,
    described: Described,
    /// How many no hold keeps.
    left: i64,
    /// The terms of a unit, for a listing on sale here.
    quote: Option<Value>,
    /// Those it comes with.
    photos: Vec<Value>,
    evidence: Option<policy::Snapshot>,
}

struct New<'a> {
    db: &'a Pool,
    of: Sources<'a>,
    maker: &'a Maker,
    asked: &'a Asked,
    id: &'a str,
    stream: &'a str,
}

impl New<'_> {
    async fn facts(&self) -> Result<Vec<Fact>, Failed> {
        Ok(streams::whole(self.db, self.stream, None).await?.facts)
    }

    /// The listing as it is now, with the version its caller is told.
    fn told(&self, facts: &[Fact], version: i64) -> Result<Answer, Stop> {
        let state = listing_state::folded(facts, self.id)?.ok_or_else(rows::unread)?;
        let answer = json!({
            "id": self.id,
            "version": version,
            "status": "draft",
            "feeQuoteFingerprint": state["feeQuoteFingerprint"],
            "state": state,
        });
        Ok(Answer::new(StatusCode::CREATED, answer))
    }

    fn repeated(&self, facts: &[Fact], last: Stored) -> Result<Answer, Stop> {
        let answer = self.told(facts, last.version)?;
        self.maker.commits.record(NAME, &[last]);
        Ok(answer)
    }

    /// What no earlier send of it did.
    async fn first(
        &self,
        attempt: &Attempt,
        mut adding: Option<&mut Adding<'_>>,
    ) -> Result<Answer, Stop> {
        let (asked, account) = (self.asked, self.maker.account());
        if let Some(shown) = &asked.shown {
            self.bridge(shown).await?;
        }
        let facts = self.facts().await?;
        if let Some(listing) = listing::folded(&facts, self.id)? {
            // Only a caller who names a listing can mean one that is there.
            if asked.named.is_none() {
                return Err(Misnamed::Conflict.into());
            }
            if listing.account != account {
                return Err(Refused::Missing.into());
            }
            let answer = self.told(&facts, facts.len() as i64)?;
            let quoted = answer.body["feeQuoteFingerprint"].as_str();
            let is_quoted = quoted.is_some_and(|quoted| !quoted.is_empty());
            if listing.native != asked.is_native {
                return Err(Refused::Rejected.because(SCOPE));
            }
            if listing.native && !is_quoted {
                return Err(Refused::Rejected.because(UNQUOTED));
            }
            return match adding {
                None => Ok(answer),
                Some(adding) => {
                    let version = adding.add().await?;
                    let mut facts = self.facts().await?;
                    facts.truncate(usize::try_from(version).unwrap_or(usize::MAX));
                    self.told(&facts, version)
                }
            };
        }
        let known = self.known(adding.as_deref_mut()).await?;
        let mut tries = TRIES;
        loop {
            tries -= 1;
            match self.stored(attempt, &known, adding.as_deref_mut()).await {
                Err(stop) if tries > 0 && stop.is_passing() => {}
                done => return done,
            }
        }
    }

    /// Whether the page showed the item as Inventory records it. Marketplace, whose own record may be behind
    /// that, then has the item as it is.
    async fn bridge(&self, shown: &Snapshot) -> Result<(), Stop> {
        let (account, item) = (self.maker.account(), &self.asked.item);
        let tenant = &self.maker.context.tenant_id;
        let current = inventory::read(self.of.stock, tenant, account, item).await;
        let current = current.map_err(|error| match error {
            inventory::Error::Database(error) => error.into(),
            inventory::Error::History => Failed("an item in stock cannot be read".into()),
        })?;
        let current = current.ok_or(Refused::NoItem)?;
        let place = &current.place;
        let is_so = current.catalog_item == shown.catalog_item
            && current.product == shown.product
            && place.id == shown.place
            && !place.is_archived
            && current.total == shown.total
            && shown.available.is_none_or(|left| left == current.available);
        if !is_so {
            return Err(Refused::Snapshot.into());
        }
        let is_there = self.asked.cap.unwrap_or(1.0) <= current.available as f64;
        if !is_there {
            return Err(Refused::Rejected.into());
        }
        let [amount, code] = current.cost.map(Value::from);
        let (amount, code) = snapshot::cost(&amount, &code)?;
        if !snapshot::address(&place.address)? {
            return Err(Refused::Rejected.into());
        }
        let address = js::stringify(&place.address);
        let options = js::stringify(&current.options.into());
        let card = Some(&current.card).filter(|card| !card.is_null());
        let card = card.map(js::stringify);
        let placed = [
            Bind::Text(&place.id),
            Bind::Text(account),
            Bind::Text(&place.name),
            Bind::Text(&place.code),
            Bind::Text(&address),
        ];
        let stocked = [
            Bind::Text(item),
            Bind::Text(account),
            Bind::Text(&current.catalog_item),
            Bind::Text(&current.product),
            Bind::Text(&options),
            Bind::Maybe(card.as_deref()),
            Bind::Text(&place.id),
            Bind::Whole(current.total),
            Bind::Maybe(amount.as_deref()),
            Bind::Maybe(code),
            Bind::Whole(current.version),
        ];
        if rows::all(self.db, PLACED, &placed).await?.is_empty() {
            return Err(Refused::NoItem.into());
        }
        if !rows::all(self.db, STOCKED, &stocked).await?.is_empty() {
            return Ok(());
        }
        // The account's row is as new already, or the row is another account's.
        let owned = rows::all(self.db, OWNED, &stocked[..2]).await?;
        (!owned.is_empty())
            .then_some(())
            .ok_or_else(|| Refused::NoItem.into())
    }

    async fn known(&self, adding: Option<&mut Adding<'_>>) -> Result<Known, Stop> {
        let (asked, account) = (self.asked, self.maker.account());
        let row = supply::single(self.db, account, &asked.item).await?;
        let row = row.ok_or(Refused::NoItem)?;
        let (supply, described) = described(&row)?;
        let mut quote = None;
        if asked.is_native {
            if described.measure.is_null() {
                return Err(Refused::Unmeasured.into());
            }
            quote = Some(quoted(self.of.terms, account, &asked.price).await?);
        }
        let photos = match adding {
            Some(adding) => adding.draw().await?,
            None => Vec::new(),
        };
        let mut evidence = None;
        // What the number of a card's certificate must be is asked wherever it is on sale.
        if asked.is_native || supply.graded() {
            let of = evidence::of_stock(self.db, account, &row, &asked.price, &now()).await?;
            evidence = Some(of);
        }
        Ok(Known {
            supply,
            described,
            left: counted(Some(&row), "available_quantity")?,
            quote,
            photos,
            evidence,
        })
    }

    /// `commitListingCreation`, once.
    async fn stored(
        &self,
        attempt: &Attempt,
        known: &Known,
        adding: Option<&mut Adding<'_>>,
    ) -> Result<Answer, Stop> {
        let (asked, account) = (self.asked, self.maker.account());
        let mut facts = self.facts().await?;
        let version = facts.len() as i64;
        if let Some(listing) = listing::folded(&facts, self.id)? {
            let is_same = listing.account == account && listing.native == asked.is_native;
            return match is_same {
                true => self.told(&facts, version),
                false => Err(Refused::Rejected.because(CHANGED)),
            };
        }
        let shelf = Shelf::load(self.db, &asked.item, self.id).await?;
        let all = || shelf.beside(known.left).max(1) as f64;
        let payload = asked.decide(account, self.id, asked.cap.unwrap_or_else(all), known)?;
        let beside: Vec<_> = shelf.named().map(anonymous).into_iter().collect();
        let events = commands::identified(attempt, vec![(CREATED, payload)]);
        let context = &self.maker.context;
        let appends = [
            AppendIdentified {
                stream: &shelf.stream,
                expected: Expected::Version(shelf.version),
                context,
                events: &beside,
            },
            AppendIdentified {
                stream: self.stream,
                expected: Expected::Version(version),
                context,
                events: &events,
            },
        ];
        let stored = closing(self.db, self.id, &appends).await;
        // Of a database that failed nobody knows whether the listing names them now, so they stay. They also do
        // where it certainly does not, once the item as the page showed it was stored.
        let may_name = match &stored {
            Ok(_) => true,
            Err(Stop::Unanswered(_) | Stop::Failed(_)) => !room::left_nothing(),
            Err(_) => false,
        };
        if let Some(adding) = adding.filter(|_| may_name) {
            adding.named();
        }
        let stored = stored?;
        self.maker.commits.record(NAME, &stored);
        facts.extend(stored.last().map(|last| Fact {
            id: last.id.clone(),
            stream: self.stream.into(),
            version: last.version,
            position: last.position,
            kind: last.kind.clone(),
            payload: last.payload.clone(),
            recorded_at: String::new(),
            occurred_at: String::new(),
            trace_id: None,
        }));
        self.told(&facts, version + 1)
    }
}

fn described(row: &Row) -> Result<(Supply, Described), Failed> {
    let of = |name: &str| row.get(name).cloned().unwrap_or_default();
    let maybe = |name: &str| of(name).as_str().map(str::to_owned);
    let supply = Supply {
        catalog_item: text(row, "catalog_catalog_item_id")?.into(),
        product: text(row, "product_id")?.into(),
        options: of("selected_options"),
        card: of("graded_card"),
        location: text(row, "storage_location_name")?.into(),
        ship_from: text(row, "ship_from_code")?.into(),
        address: of("ship_from_address"),
    };
    let described = Described {
        language: maybe("item_language_code"),
        title: maybe("item_title"),
        subtitle: maybe("item_subtitle"),
        summary: maybe("product_summary"),
        measure: of("product_measure_snapshot"),
    };
    Ok((supply, described))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::tests::{ACCOUNT, NAME as KEY};
    use chase_sets_marketplace_inventory_supply_runner::policy::Digits;
    use chase_sets_marketplace_listing_command_runner::Key;

    fn body(changed: &[(&str, Value)]) -> Value {
        let mut body = json!({
            "inventoryItemId": " inv_1 ",
            "priceAmount": "12.50",
            "priceCurrencyCode": "usd",
            "idempotencyKey": KEY,
        });
        for (name, value) in changed {
            body[*name] = value.clone();
        }
        body
    }

    fn read(changed: &[(&str, Value)]) -> Result<Asked, Stop> {
        let (headers, body) = (HeaderMap::new(), body(changed));
        let (asked, _) = Asked::read(&headers, &body)?;
        Ok(asked)
    }

    #[test]
    fn what_is_asked_for_is_read() {
        let asked = read(&[]).unwrap();
        assert_eq!(
            (asked.item.as_str(), asked.cap, asked.is_native),
            ("inv_1", None, true)
        );
        assert_eq!(
            (asked.shown, asked.named, asked.limits),
            (None, None, [None; 3])
        );
        for all in [Value::Null, json!("")] {
            assert_eq!(read(&[("quantityCap", all)]).unwrap().cap, None);
        }
        for (cap, units) in [(json!(" 0x3 "), 3.0), (json!(0), 0.0), (json!([]), 0.0)] {
            assert_eq!(read(&[("quantityCap", cap)]).unwrap().cap, Some(units));
        }
        let own = [
            ("maxUnitsPerDay", json!("2")),
            ("listingIdOverride", json!(" lst_2 ")),
            ("publicationScope", json!("channel-only")),
        ];
        let own = read(&own).unwrap();
        assert_eq!(own.limits, [None, Some(2.0), None]);
        assert_eq!(
            (own.named.as_deref(), own.is_native),
            (Some("lst_2"), false)
        );
    }

    #[test]
    fn what_is_wrong_first_is_told_first() {
        let abroad = || ("publicationScope", json!("channel-only"));
        for (changed, why) in [
            (
                vec![("other", Value::Null), ("priceCurrencyCode", json!("x"))],
                Refused::Field,
            ),
            (
                vec![("purchaseLimits", json!({ "max_units_per_day": 1 }))],
                Refused::Field,
            ),
            (vec![("priceCurrencyCode", Value::Null)], Refused::Currency),
            (vec![("publicationScope", Value::Null)], Refused::Field),
            (
                vec![
                    abroad(),
                    ("priceAmount", json!(12)),
                    ("idempotencyKey", json!("")),
                ],
                Refused::Rejected,
            ),
            (
                vec![
                    ("inventorySnapshot", json!({ "other": 1 })),
                    ("idempotencyKey", json!("")),
                ],
                Refused::Field,
            ),
            (
                vec![
                    ("idempotencyKey", json!("")),
                    ("inventoryItemId", json!("1")),
                ],
                Refused::Misnamed(Misnamed::Unnamed),
            ),
            (vec![("inventoryItemId", json!("1"))], Refused::Address),
            (vec![("inventoryItemId", json!(1))], Refused::Address),
            (vec![("listingIdOverride", json!("lst_"))], Refused::Address),
            (
                vec![("listingIdOverride", json!("lst_a b"))],
                Refused::Address,
            ),
            (vec![("listingIdOverride", json!(" "))], Refused::Address),
        ] {
            assert_eq!(read(&changed), Err(Stop::Refused(why)), "{changed:?}");
        }
    }

    #[test]
    fn a_form_says_what_a_body_does() {
        let form = |fields: &[(&str, &str)]| {
            let part = |(name, text): &(&str, &str)| {
                format!("--x\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{text}\r\n")
            };
            let parts: String = fields.iter().map(part).collect();
            let form = format!("{parts}--x--\r\n").into_bytes();
            said(&Form::read("multipart/form-data; boundary=x", &form).unwrap())
        };
        let (headers, named) = (HeaderMap::new(), ("idempotencyKey", KEY));
        let fields = [
            ("inventoryItemId", " inv_1 "),
            ("priceAmount", "12.50"),
            ("priceCurrencyCode", "usd"),
            named,
            // None of these says anything.
            ("publicationScope", ""),
            ("requestHash", ""),
            ("evidence", "no file"),
            ("listingPhotoAltText", "of none"),
            // The first of two counts.
            ("priceAmount", "1.00"),
        ];
        let said = form(&fields).unwrap();
        let (asked, _) = Asked::read(&headers, &said).unwrap();
        assert_eq!(asked, read(&[]).unwrap());
        assert_eq!(said["quantityCap"], "");
        assert_eq!(form(&[named, ("purchaseLimits", "{}")]), None);
        // What it leaves out is empty and not missing, but for what has a meaning when it is.
        let bare = form(&[]).unwrap();
        assert_eq!(
            (&bare["priceCurrencyCode"], bare.get("idempotencyKey")),
            (&json!(""), None)
        );
    }

    #[test]
    fn a_listing_is_asked_for_in_one_form() {
        let key = Key::given(KEY).unwrap();
        let hash = |changed: &[(&str, Value)]| {
            let asked = read(changed).unwrap();
            let attempt = Attempt::listing(&CREATE, ACCOUNT, &key, &asked.item, &asked.request());
            attempt.unwrap().metadata()["marketplaceAttempt"]["requestHash"].clone()
        };
        let first = hash(&[]);
        for same in [
            ("priceAmount", json!(12.5)),
            ("quantityCap", json!("")),
            ("publicationScope", json!("native")),
            ("purchaseLimits", json!({})),
        ] {
            assert_eq!(hash(&[same]), first);
        }
        for other in [
            ("priceCurrencyCode", json!("USD")),
            ("quantityCap", json!(1)),
            ("listingIdOverride", json!("lst_2")),
            ("maxUnitsPerDay", json!(1)),
        ] {
            assert_ne!(hash(&[other]), first);
        }
    }

    fn known(card: Value, is_native: bool) -> Known {
        let quote = json!({
            "marketplace_sales_fee_unit_amount": "1.50",
            "seller_net_unit_amount": "11.00",
            "marketplace_sales_fee_percentage_bps": 1000,
            "marketplace_sales_fee_fixed_amount": "0.25",
            "marketplace_sales_fee_cap_amount": null,
            "shipping_allowance_percentage_bps": 500,
            "schedule_id": "sch_1",
            "agreement_id": null,
            "resolved_at": "2026-12-02T00:00:00.000Z",
            "fee_quote_fingerprint": "f",
        });
        let row = json!({
            "catalog_catalog_item_id": "cat_1",
            "product_id": "cat_1::raw",
            "item_title": " Card ",
            "selected_options": [],
            "graded_card": card,
            "storage_location_name": "Shop",
            "ship_from_code": "MAIN",
            "ship_from_address": {
                "name": "Ada", "line1": "1 Main", "city": "Troy", "state": "NY",
                "postalCode": "12180", "country": "US",
            },
        });
        let (supply, described) = described(row.as_object().unwrap()).unwrap();
        let policy = policy::Policy::read(&evidence::compiled().unwrap()).unwrap();
        let facts = policy::Facts {
            catalog_item: "cat_1",
            product: "cat_1::raw",
            blueprint: None,
            categories: &[],
            options: Some(&[]),
            graded: false,
            price: "12.50",
            reviews: 0,
            badges: &[],
        };
        let document = policy::Document {
            id: None,
            version: None,
        };
        let snapshot = policy.snapshot(&document, &facts, "2026-12-02T00:00:00.000Z");
        let mut snapshot = snapshot.unwrap().unwrap();
        snapshot.certificates = vec![Digits {
            minimum_digits: 8,
            maximum_digits: 8,
        }];
        Known {
            supply,
            described,
            left: 5,
            quote: is_native.then_some(quote),
            photos: Vec::new(),
            evidence: Some(snapshot),
        }
    }

    #[test]
    fn a_listing_says_what_was_asked_of_it() {
        let decide = |changed: &[(&str, Value)], units: f64, of: &Known| {
            read(changed).unwrap().decide(ACCOUNT, "lst_1", units, of)
        };
        let here = known(Value::Null, true);
        let made = decide(&[], 5.0, &here).unwrap();
        for (name, value) in [
            ("listingId", json!("lst_1")),
            ("itemTitle", json!("Card")),
            ("priceAmount", json!("12.50")),
            ("priceCurrencyCode", json!("USD")),
            ("quantityCap", json!(5)),
            ("followsStock", json!(true)),
            ("feeQuoteFingerprint", json!("f")),
            ("purchaseLimits", kept(&[None; 3])),
        ] {
            assert_eq!(made[name], value, "{name}");
        }
        assert_eq!(made["feeLocks"][0]["unitCount"], 5);
        let capped = [("quantityCap", json!(2)), ("maxUnitsPerOrder", json!(2))];
        let made = decide(&capped, 2.0, &here).unwrap();
        assert_eq!(made.get("followsStock"), None);
        assert_eq!(made["purchaseLimits"]["maxUnitsPerOrder"], 2);

        let rejected = |why: &str| Err(Refused::Rejected.because(why.to_owned()));
        for units in [0.0, 1.5, -1.0, f64::NAN] {
            let why = "Listing quantity cap must be a positive whole number.";
            let told = decide(&[("quantityCap", json!(1))], units, &here);
            assert_eq!(told, rejected(why));
        }
        let told = decide(&[], 2_147_483_648.0, &here);
        let why = "Listing quantity cap must be at most 2147483647.";
        assert_eq!(told, rejected(why));
        let why = "Maximum units per order cannot exceed the listing quantity cap.";
        assert_eq!(decide(&capped, 1.0, &here), rejected(why));

        let elsewhere = ("publicationScope", json!("channel-only"));
        let one = ("quantityCap", json!(1));
        let card = known(Value::Null, false);
        assert_eq!(
            decide(std::slice::from_ref(&elsewhere), 5.0, &card),
            Err(Refused::Rejected.into())
        );
        let made = decide(&[elsewhere.clone(), one.clone()], 1.0, &card).unwrap();
        assert_eq!(
            (&made["publicationScope"], &made["feeLocks"]),
            (&json!("channel-only"), &json!([]))
        );
        let free = "Price amount must be greater than zero.";
        let abroad = "Channel-only reference currency must be an ISO-4217 currency.";
        for (name, value, why) in [
            ("priceAmount", "ten", free),
            ("priceAmount", "0", free),
            ("priceAmount", "-1", free),
            ("priceCurrencyCode", "zzz", abroad),
        ] {
            let changed = (name, json!(value));
            let told = decide(&[elsewhere.clone(), one.clone(), changed], 1.0, &card);
            assert_eq!(told, rejected(why));
        }
        // A graded card on sale elsewhere needs its number, and here a draft of it does not.
        let slab = json!({ "gradingCompany": "PSA", "grade": "10", "certificationNumber": null, "conditionDescriptors": [] });
        let misfit = |why: &str| Err(Refused::Certificate.because(why.to_owned()));
        let unnumbered = "Graded cards require a certification number.";
        let of = known(slab.clone(), false);
        assert_eq!(
            decide(&[elsewhere, one.clone()], 1.0, &of),
            misfit(unnumbered)
        );
        assert!(decide(std::slice::from_ref(&one), 1.0, &known(slab.clone(), true)).is_ok());
        let mut numbered = slab;
        numbered["certificationNumber"] = "1".into();
        let why = "PSA certification numbers must use 8 to 8 digits.";
        assert_eq!(decide(&[one], 1.0, &known(numbered, true)), misfit(why));
    }
}
