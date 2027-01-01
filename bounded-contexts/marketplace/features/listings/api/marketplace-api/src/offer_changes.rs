//! What is changed of an offer under a name its caller gave the change: a buyer makes one or asks another
//! price, and a seller declines one. `route.ts`, `runtime.ts` and `domain.ts` of the offers, and
//! `offer-seller-controls.ts`.
//!
//! Each is decided from the events of what it changes, and is stored with its name in one append. A buyer
//! who is away from offers, and the policy an offer follows, are held as they were read until then.

use crate::{
    Row,
    attempts::{Attempt, Done, OFFER_DECLINE, OFFER_PRICE, OFFER_SUBMIT, Trouble, is_id},
    changes::{BEHIND, Maker, Stop, UNREADABLE, event, fields, number, odd, text},
    collation::compared,
    counted, is_object,
    offer::{self, MOST_EVENTS, Standing, standing},
    offer_policies::{self, Policy},
    offers::{MISSING, match_of, named},
    streams,
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, coerce,
    rows::{self, Bind},
};
use chase_sets_event_store::{Append, Expected, Pool, create_id, now};
use chase_sets_marketplace_inventory_supply_runner::policy::cents;
use chase_sets_marketplace_managed_offer_work_runner::offer::{
    self as managed, EVALUATED, PRICE_UPDATED, SUBMITTED,
};
use chase_sets_marketplace_seller_availability_sweeps_runner as availability;
use chase_sets_product_selection::{Product, entry, product};
use chase_sets_projection_runner::{Fact, js};
use http::StatusCode;
use serde_json::{Map, Value, json};

/// The surfaces whose limits an account and an address have for the offers they make.
pub const BY_ACCOUNT: &str = "marketplace.offer.submit.account";
pub const BY_ADDRESS: &str = "marketplace.offer.submit.ip";
/// `rateLimitEnvKey` of each.
pub const ACCOUNT_KEY: &str = "MARKETPLACE_OFFER_SUBMIT_ACCOUNT";
pub const ADDRESS_KEY: &str = "MARKETPLACE_OFFER_SUBMIT_IP";

const DECLINED: &str = "marketplace.offer.match-declined";
const MUTED: &str = "marketplace.offer.buyer-muted";
const UNMUTED: &str = "marketplace.offer.buyer-unmuted";

const NO_CURRENCY: &str = "Offer price currency code must be a three-letter ISO-4217 code.";
const NO_PRICE: &str =
    "Offer price amount must be a valid decimal within the supported money range.";
const NEVER_MADE: &str = "Offer must be submitted first.";

/// `DEFAULT_MARKETPLACE_OFFER_ABUSE_POLICY`
const MOST_IN_A_DAY: i64 = 25;
/// `MAX_OFFER_QUANTITY`
const MOST_UNITS: f64 = 2_147_483_647.0;
/// `MAX_OFFER_TEXT_LENGTH`
pub const MOST_TEXT: usize = 1024;

const ITEM: &str =
    "SELECT status, product_schema FROM marketplace_catalog_items WHERE catalog_item_id = $1";

/// `findOwnActiveListingForProduct`
const OWN: &str = "SELECT 1 AS found FROM marketplace_listing_pages \
    WHERE account_id = $1 AND product_id = $2 AND status = 'active' LIMIT 1";

/// `loadSubmissionGuard`
const RECENT: &str = "SELECT COUNT(*) AS count FROM marketplace_offer_pages \
    WHERE buyer_account_id = $1 AND created_at >= now() - interval '24 hours'";

/// `POST /account/offers/submitted`
pub async fn submit(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let made = async { submitted(db, maker, Asked::read(&body)?).await };
    told(made.await, |done| {
        Answer::new(StatusCode::CREATED, answered(done, "submitted"))
    })
}

/// `PATCH /account/offers/submitted/{id}/price`
pub async fn price(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    told(priced(db, maker, id, body).await, |done| {
        Answer::ok(answered(done, done.status.unwrap_or_default()))
    })
}

/// `POST /account/offers/matches/{id}/decline`
pub async fn decline(db: &Pool, maker: &Maker, id: &str, body: Body) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    told(declined(db, maker, id, body).await, |done| {
        Answer::new(StatusCode::CREATED, answered(done, "declined"))
    })
}

fn answered(done: &Done, status: &str) -> Value {
    json!({ "id": done.id, "version": done.version, "status": status })
}

fn told(made: Result<Done, Stop>, tell: impl Fn(&Done) -> Answer) -> Result<Answer, Failed> {
    match made {
        Ok(done) => Ok(tell(&done)),
        Err(stop) => refused(stop),
    }
}

/// `validationError`. A failure that is not the caller's is told as one.
pub fn refused(stop: Stop) -> Result<Answer, Failed> {
    let (code, words) = match stop {
        Stop::Refused(words) => ("validation_failed", words),
        Stop::Overtaken => ("conflict", BEHIND),
        Stop::Attempt(trouble) => trouble.told(),
        Stop::Told(answer) => return Ok(*answer),
        Stop::Failed(failed) => return Err(failed),
        Stop::Held | Stop::Unsafe(_) | Stop::Reported => {
            return Err(Failed("an offer has no such refusal".into()));
        }
    };
    let status = match code {
        "attempt_conflict" | "history_incomplete" | "conflict" => StatusCode::CONFLICT,
        _ => StatusCode::BAD_REQUEST,
    };
    Ok(Answer::error(status, code, words))
}

/// Whatever keeps events from being read.
pub fn incomplete() -> Stop {
    Stop::Attempt(Trouble::HistoryIncomplete)
}

/// Every event of a stream that decides an offer.
pub async fn history(db: &Pool, stream: &str) -> Result<Vec<Fact>, Stop> {
    let history = streams::whole(db, stream, Some(MOST_EVENTS)).await;
    Ok(history.map_err(|_| incomplete())?.facts)
}

/// The offer of a stream, where there is one.
pub async fn current(db: &Pool, id: &str) -> Result<Option<Standing>, Stop> {
    let facts = history(db, &offer::stream(id)).await?;
    standing(&facts).ok_or_else(incomplete)
}

/// What the change came to when it was sent before.
pub async fn earlier(db: &Pool, maker: &Maker, attempt: &Attempt) -> Result<Option<Done>, Stop> {
    let first = attempt.read(db, maker).await;
    first.map_err(|stop| match stop {
        Stop::Failed(_) => incomplete(),
        stop => stop,
    })
}

/// `String(value)`, where a value was sent at all.
pub fn hash(body: &Value) -> Result<Option<String>, Stop> {
    let hash = body.get("requestHash").map(coerce::string);
    hash.map(|hash| hash.ok_or(Stop::Refused(UNREADABLE)))
        .transpose()
}

/// `parseTypedIdBoundary` of the offer a path names.
fn offer_id(id: &str) -> Result<&str, Stop> {
    named(id, "offerId").map_err(|refused| Stop::Told(Box::new(refused)))
}

/// `assertOfferRequestIds` of an offer. Nothing is stored under a name with other characters.
pub fn known(id: &str) -> Result<(), Stop> {
    let words = "That offer ID isn't valid. Check it and try again.";
    is_id(id).then_some(()).ok_or(Stop::Refused(words))
}

/// An offer as its buyer asked for it.
pub struct Asked {
    pub name: String,
    pub hash: Option<String>,
    pub id: Option<String>,
    /// `marketplaceOfferCanonicalRequest`
    pub request: Value,
}

impl Asked {
    fn read(body: &Value) -> Result<Self, Stop> {
        let name = text(body, "attemptId")?;
        let hash = hash(body)?;
        let id = match body.get("offerId") {
            None | Some(Value::Null) => None,
            Some(Value::String(id)) if id.is_empty() => None,
            Some(id) => Some(offer_id(id.as_str().unwrap_or_default())?.to_owned()),
        };
        let mut request = json!({
            "catalogItemId": text(body, "catalogItemId")?,
            "productId": text(body, "productId")?,
            "itemTitle": text(body, "itemTitle")?,
            "itemSubtitle": optional(body, "itemSubtitle")?,
            "selectedOptions": options(body)?,
            "productSummary": optional(body, "productSummary")?,
            "shippingDestinationSnapshot": destination(body.get("shippingDestinationSnapshot"))?,
            "priceAmount": text(body, "priceAmount")?,
            "priceCurrencyCode": text(body, "priceCurrencyCode")?,
            "quantityRequested": number(body, "quantityRequested")?,
        });
        if let Some(id) = &id {
            request["offerId"] = id.as_str().into();
        }
        Ok(Self {
            name,
            hash,
            id,
            request,
        })
    }

    /// `assertOfferRequestIds`
    fn known(&self) -> Result<(), Stop> {
        self.id.as_deref().map_or(Ok(()), known)?;
        for (name, words) in [
            (
                "catalogItemId",
                "That item ID isn't valid. Check it and try again.",
            ),
            (
                "productId",
                "That product ID isn't valid. Check it and try again.",
            ),
        ] {
            if !is_id(self.said(name)) {
                return Err(Stop::Refused(words));
            }
        }
        Ok(())
    }

    fn said(&self, name: &str) -> &str {
        self.request[name].as_str().unwrap_or_default()
    }
}

/// `value == null ? null : String(value)`
fn optional(of: &Value, name: &str) -> Result<Value, Stop> {
    match of.get(name) {
        None | Some(Value::Null) => Ok(Value::Null),
        Some(_) => text(of, name).map(Value::from),
    }
}

/// `parseVersionSelection`
fn options(body: &Value) -> Result<Value, Stop> {
    let sent = body.get("selectedOptions").and_then(Value::as_array);
    let whole = sent.into_iter().flatten().filter(|option| {
        ["dimensionId", "optionId"]
            .iter()
            .all(|name| option.get(name).is_some())
    });
    let read = whole.map(|option| {
        let (dimension, option) = (text(option, "dimensionId")?, text(option, "optionId")?);
        Ok(json!({ "dimensionId": dimension, "optionId": option }))
    });
    read.collect()
}

/// `parseShippingDestination`
pub fn destination(sent: Option<&Value>) -> Result<Value, Stop> {
    let sent = sent.unwrap_or(&Value::Null);
    let country = match optional(sent, "country")? {
        Value::Null => "US".into(),
        country => country,
    };
    Ok(json!({
        "name": text(sent, "name")?,
        "company": optional(sent, "company")?,
        "line1": text(sent, "line1")?,
        "line2": optional(sent, "line2")?,
        "city": text(sent, "city")?,
        "state": text(sent, "state")?,
        "postalCode": text(sent, "postalCode")?,
        "country": country,
        "phone": optional(sent, "phone")?,
        "email": optional(sent, "email")?,
    }))
}

/// Text with something in it, trimmed.
fn trimmed(value: &Value) -> Option<&str> {
    let text = value.as_str().map(js::trim);
    text.filter(|text| !text.is_empty())
}

/// `ensureReadableText`: the events of an offer are read back with no longer text.
fn readable(text: &str, words: &'static str) -> Result<(), Stop> {
    let is_so = js::length(text) <= MOST_TEXT;
    is_so.then_some(()).ok_or(Stop::Refused(words))
}

/// `normalizeAddressSnapshot` of an address nobody has verified.
fn address(sent: &Value) -> Result<Value, Stop> {
    let mut kept = Map::new();
    for (name, missing) in [
        ("name", "Shipping destination name is required."),
        ("line1", "Shipping destination line 1 is required."),
        ("city", "Shipping destination city is required."),
        ("state", "Shipping destination state is required."),
        (
            "postalCode",
            "Shipping destination postal code is required.",
        ),
        ("country", "Shipping destination country is required."),
    ] {
        let line = trimmed(&sent[name]).ok_or(Stop::Refused(missing))?;
        let line = match name {
            "country" => line.to_uppercase(),
            _ => line.to_owned(),
        };
        kept.insert(name.into(), line.into());
    }
    for name in ["company", "line2", "phone", "email"] {
        kept.insert(name.into(), trimmed(&sent[name]).into());
    }
    let mut lines = kept.values().filter_map(Value::as_str);
    let words = "Each line of the shipping address must be 1024 characters or fewer.";
    lines.try_for_each(|line| readable(line, words))?;
    kept.insert("verification".into(), Value::Null);
    Ok(kept.into())
}

/// `normalizeOfferPriceCurrencyCode`
fn currency(sent: &str) -> Result<String, Stop> {
    let code = js::trim(sent).to_uppercase();
    let is_code = code.len() == 3 && code.bytes().all(|one| one.is_ascii_uppercase());
    is_code.then_some(code).ok_or(Stop::Refused(NO_CURRENCY))
}

/// `normalizeMoneyAmount` of an offer, in cents.
fn offered(sent: &str) -> Result<u64, Stop> {
    match cents(sent).ok_or(Stop::Refused(NO_PRICE))? {
        0 => Err(Stop::Refused(
            "Offer price amount must be greater than zero.",
        )),
        cents => Ok(cents),
    }
}

fn written(cents: u64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// `ensureOfferQuantity`
fn quantity(sent: &Value) -> Result<i64, Stop> {
    // What is no number is none here either.
    let units = sent.as_f64().unwrap_or_default();
    if units.fract() != 0.0 || units <= 0.0 {
        return Err(Stop::Refused(
            "Offer quantity requested must be a positive whole number.",
        ));
    }
    if units > MOST_UNITS {
        return Err(Stop::Refused(
            "Offer quantity requested must be at most 2147483647.",
        ));
    }
    Ok(units as i64)
}

fn invalid(words: &str) -> Stop {
    Stop::told(StatusCode::BAD_REQUEST, "validation_failed", words)
}

/// `submitOffer`
pub async fn submitted(db: &Pool, maker: &Maker, asked: Asked) -> Result<Done, Stop> {
    asked.known()?;
    let buyer = maker.account();
    let (about, name) = (asked.said("productId"), &asked.name);
    let hash = asked.hash.as_deref();
    let attempt = Attempt::matching(&OFFER_SUBMIT, buyer, about, name, hash, &asked.request)?;
    if let Some(first) = earlier(db, maker, &attempt).await? {
        return Ok(first);
    }
    let currency = currency(asked.said("priceCurrencyCode"))?;
    let product = chosen(db, &asked).await?;
    let own = [Bind::Text(buyer), Bind::Text(&product.id)];
    if !rows::all(db, OWN, &own).await?.is_empty() {
        return Err(Stop::Refused(
            "Accounts cannot offer on their own listings.",
        ));
    }
    let recent = rows::all(db, RECENT, &[Bind::Text(buyer)]).await?;
    if counted(recent.first(), "count")? >= MOST_IN_A_DAY {
        return Err(too_many());
    }
    let mut seen = Presence::read(db, buyer).await?;
    if seen.is_away {
        let first = earlier(db, maker, &attempt).await?;
        return first.ok_or_else(away);
    }
    let id = asked.id.clone().unwrap_or_else(|| create_id("off"));
    let facts = history(db, &offer::stream(&id)).await?;
    if standing(&facts).ok_or_else(incomplete)?.is_some() {
        // The same request may have made it since its attempt was read.
        let first = earlier(db, maker, &attempt).await?;
        return first.ok_or(Stop::Refused("Offer has already been submitted."));
    }
    let offer = submission(&asked, &id, buyer, product, &currency)?;
    // The database does not take these.
    if has_nul(&offer) {
        return Err(Stop::Refused(UNREADABLE));
    }
    let done = Done {
        id: id.clone(),
        version: facts.len() as i64 + 1,
        ..Done::default()
    };
    let (own, guard) = (offer::stream(&id), availability::stream(buyer));
    let events = [event(SUBMITTED, offer)];
    let mut is_second = false;
    loop {
        let change = [
            Append {
                stream: &own,
                expected: Expected::Version(facts.len() as i64),
                context: &maker.context,
                events: &events,
            },
            Append {
                stream: &guard,
                expected: Expected::Version(seen.version),
                context: &maker.context,
                events: &[],
            },
        ];
        let made = attempt.commit(db, maker, &change, done.clone()).await;
        if made != Err(Stop::Overtaken) {
            return made;
        }
        // The buyer may have changed another setting than that of offers.
        let latest = Presence::read(db, buyer).await?;
        if latest.is_away {
            return Err(away());
        }
        if is_second || latest.version == seen.version {
            return Err(Stop::Overtaken);
        }
        (seen, is_second) = (latest, true);
    }
}

/// Whether a buyer is away from offers, by the events of it.
struct Presence {
    is_away: bool,
    version: i64,
}

impl Presence {
    async fn read(db: &Pool, buyer: &str) -> Result<Self, Stop> {
        let facts = history(db, &availability::stream(buyer)).await?;
        let state = availability::State::of(&facts).map_err(|_| incomplete())?;
        Ok(Self {
            is_away: state.offers.is_some(),
            version: facts.len() as i64,
        })
    }
}

fn away() -> Stop {
    let words = "Offers are unavailable while you are Away from Offers.";
    Stop::told(StatusCode::CONFLICT, "offer_not_open", words)
}

/// `MarketplaceOfferAbuseControlError`
fn too_many() -> Stop {
    let error = json!({
        "code": "offer_daily_submission_cap_reached",
        "message": format!(
            "You can submit up to {MOST_IN_A_DAY} offers per day. Try again after your daily window resets."
        ),
        "details": {
            "policyVersion": "marketplace-offer-abuse-controls-v2",
            "limit": MOST_IN_A_DAY,
        },
    });
    let answer = Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }));
    Stop::Told(Box::new(answer))
}

/// The product that the options name, where it is the one that is asked for.
async fn chosen(db: &Pool, asked: &Asked) -> Result<Product, Stop> {
    let item = asked.said("catalogItemId");
    let missing = Stop::Refused("Catalog item not found.");
    let found = rows::all(db, ITEM, &[Bind::Text(item)]).await?;
    let found = found.first().ok_or(missing)?;
    if crate::text(found, "status")? != "active" {
        return Err(Stop::Refused(
            "Offers may only reference active catalog items.",
        ));
    }
    let named = asked.request["selectedOptions"].as_array();
    let selection = named.into_iter().flatten().map(|option| {
        let missing = "Selected options must include a dimension.";
        let dimension = trimmed(&option["dimensionId"]).ok_or(Stop::Refused(missing))?;
        let missing = "Selected options must include an option.";
        let option = trimmed(&option["optionId"]).ok_or(Stop::Refused(missing))?;
        Ok(entry(Some(&dimension.into()), Some(&option.into())))
    });
    let selection: Vec<Value> = selection.collect::<Result<_, Stop>>()?;
    let schema = found
        .get("product_schema")
        .filter(|schema| is_object(schema));
    let product = product(item, schema, &selection).map_err(|_| rows::unread())?;
    let product = product.map_err(|problem| invalid(&problem))?;
    if js::trim(asked.said("productId")) != product.id {
        return Err(Stop::Refused(
            "Offer product id does not match the selected options.",
        ));
    }
    Ok(product)
}

/// What the event that makes an offer says.
fn submission(
    asked: &Asked,
    id: &str,
    buyer: &str,
    product: Product,
    currency: &str,
) -> Result<Value, Stop> {
    let request = &asked.request;
    let title = trimmed(&request["itemTitle"])
        .ok_or(Stop::Refused("Offer must include an item title snapshot."))?;
    readable(title, "The item's title must be 1024 characters or fewer.")?;
    let mut options = product.selection;
    options.sort_by(|left, right| {
        let part = |of: &Value, name: &str| of[name].as_str().unwrap_or_default().to_owned();
        let by = |name| compared(&part(left, name), &part(right, name));
        by("dimensionId").then_with(|| by("optionId"))
    });
    let destination = address(&request["shippingDestinationSnapshot"])?;
    let price = offered(asked.said("priceAmount"))?;
    Ok(json!({
        "offerId": id,
        "buyerAccountId": buyer,
        "catalogItemId": js::trim(asked.said("catalogItemId")),
        "productId": product.id,
        "itemTitle": title,
        "itemSubtitle": trimmed(&request["itemSubtitle"]),
        "selectedOptions": options,
        "productSummary": trimmed(&request["productSummary"]),
        "shippingDestinationSnapshot": destination,
        "priceAmount": written(price),
        "priceCurrencyCode": currency,
        "quantityRequested": quantity(&request["quantityRequested"])?,
    }))
}

/// Whether a text of it has the one character PostgreSQL does not keep.
fn has_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(items) => items.iter().any(has_nul),
        Value::Object(fields) => fields.values().any(has_nul),
        _ => false,
    }
}

/// `updateOfferPrice`
pub async fn priced(db: &Pool, maker: &Maker, id: &str, body: Value) -> Result<Done, Stop> {
    let name = text(&body, "attemptId")?;
    let hash = hash(&body)?;
    let id = offer_id(id)?;
    let amount = text(&body, "priceAmount")?;
    let code = text(&body, "priceCurrencyCode")?;
    known(id)?;
    let request = json!({ "offerId": id, "priceAmount": amount, "priceCurrencyCode": code });
    let buyer = maker.account();
    let attempt = Attempt::matching(&OFFER_PRICE, buyer, id, &name, hash.as_deref(), &request)?;
    if let Some(first) = earlier(db, maker, &attempt).await? {
        return Ok(first);
    }
    let standing = current(db, id).await?;
    let standing = standing.ok_or(Stop::Refused(NEVER_MADE))?;
    let policy = match &standing.offer.policy {
        Some(policy) => {
            let facts = history(db, &offer_policies::stream(policy)).await?;
            Some(Policy::read(&facts).ok_or_else(incomplete)?)
        }
        None => None,
    };
    let changed = repriced(&standing, policy.as_ref(), buyer, &amount, &code)?;
    let version = standing.offer.version;
    let mut events = Vec::new();
    if let Some((price, code)) = changed {
        let priced = json!({
            "offerId": id,
            "buyerAccountId": buyer,
            "priceAmount": price,
            "priceCurrencyCode": code,
        });
        events.push(event(PRICE_UPDATED, priced));
        if let Some(policy) = &policy {
            let evaluated = json!({
                "offerId": id,
                "policyId": policy.id,
                "policyVersion": policy.version,
                "operationId": format!("manual_{id}_{version}"),
                "status": "applied",
                "reason": "buyer-price-edit",
                "evidence": {
                    "policyRevision": policy.revision,
                    "offerVersion": version,
                    "priceAmount": amount,
                    "currency": policy.currency,
                },
            });
            events.push(event(EVALUATED, evaluated));
        }
    }
    let own = offer::stream(id);
    let guard = policy
        .as_ref()
        .map(|policy| (policy.version, standing.offer.policy.as_deref()));
    let guard = guard.and_then(|(version, id)| Some((version, offer_policies::stream(id?))));
    let mut change = Vec::new();
    if let Some((version, stream)) = &guard {
        change.push(Append {
            stream,
            expected: Expected::Version(*version),
            context: &maker.context,
            events: &[],
        });
    }
    change.push(Append {
        stream: &own,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &events,
    });
    let done = Done {
        id: id.to_owned(),
        status: Some(standing.status),
        version: version + events.len() as i64,
        ..Done::default()
    };
    match attempt.commit(db, maker, &change, done).await {
        Err(Stop::Overtaken) if guard.is_some() => Err(Stop::told(
            StatusCode::CONFLICT,
            "managed_offer_conflict",
            "Offer authority or price changed. Refresh and confirm the current Offer before retrying.",
        )),
        made => made,
    }
}

/// The price an offer comes to have, none where it has it already. An offer that follows a policy is
/// changed within it alone.
fn repriced(
    standing: &Standing,
    policy: Option<&Policy>,
    buyer: &str,
    amount: &str,
    code: &str,
) -> Result<Option<(String, String)>, Stop> {
    let offer = &standing.offer;
    let asked = || Ok::<_, Stop>((written(offered(amount)?), currency(code)?));
    if let Some(policy) = policy {
        admit(policy, standing, &offer.price, offer.currency.as_deref())?;
        let (price, code) = asked()?;
        admit(policy, standing, &price, Some(&code))?;
    }
    if !["submitted", "paused"].contains(&standing.status) {
        return Err(Stop::Refused(
            "Only open or paused Offers can change price.",
        ));
    }
    if offer.buyer != buyer {
        return Err(Stop::Refused(
            "Only the Offer's buyer can change its price.",
        ));
    }
    let (price, code) = asked()?;
    let is_new = price != offer.price || Some(code.as_str()) != offer.currency.as_deref();
    Ok(is_new.then_some((price, code)))
}

/// `assertBuyerOfferPolicyAdmission`, of the offer at a price.
pub fn admit(
    policy: &Policy,
    standing: &Standing,
    price: &str,
    currency: Option<&str>,
) -> Result<(), Stop> {
    let offer = &standing.offer;
    let refuse = |words| Err(Stop::Refused(words));
    if policy.status != "active" || policy.authority.is_null() {
        return refuse("Only active policies admit managed changes or acceptance.");
    }
    let offers = policy.authority["offers"].as_array();
    let selected = offers
        .into_iter()
        .flatten()
        .find(|selected| selected["offerId"] == *offer.id);
    let Some(selected) = selected.filter(|_| offer.policy == policy.id) else {
        return refuse("Offer is outside authorized policy scope.");
    };
    if policy.buyer.as_ref() != Some(&offer.buyer) {
        return refuse("Offer selection is unavailable.");
    }
    if standing.status != "submitted" {
        return refuse("Only submitted Offers can be selected.");
    }
    if policy.authority["currency"].as_str() != currency {
        return refuse("Offer currency must match policy currency.");
    }
    suits(selected, offer, price)
}

/// Whether a policy names an offer as it is, and at a price it allows.
pub fn suits(selected: &Value, offer: &managed::Offer, price: &str) -> Result<(), Stop> {
    let refuse = |words| Err(Stop::Refused(words));
    if selected["catalogItemId"] != *offer.catalog_item
        || selected["productId"] != *offer.product
        || selected["quantity"].as_f64() != Some(offer.quantity as f64)
    {
        return refuse("Offer scope and quantity must match exactly.");
    }
    if selected["selectedOptions"] != offer.options {
        return refuse("Offer options must match exactly.");
    }
    let most = selected["maximumUnitItemAmount"].as_str().and_then(cents);
    let (Some(price), Some(most)) = (cents(price), most) else {
        return Err(odd());
    };
    if price > most {
        return refuse("Current unit item amount exceeds the buyer maximum.");
    }
    Ok(())
}

/// `declineOfferMatch`
pub async fn declined(db: &Pool, maker: &Maker, id: &str, body: Value) -> Result<Done, Stop> {
    let name = text(&body, "attemptId")?;
    let hash = hash(&body)?;
    let id = offer_id(id)?;
    known(id)?;
    let seller = maker.account();
    let request = json!({ "offerId": id });
    let attempt = Attempt::matching(&OFFER_DECLINE, seller, id, &name, hash.as_deref(), &request)?;
    if let Some(first) = earlier(db, maker, &attempt).await? {
        return Ok(first);
    }
    let found = match_of(db, seller, id).await?;
    let found = found.ok_or(Stop::Refused(MISSING))?;
    if crate::text(&found, "fill_source")? == "inventory" {
        return Err(Stop::told(
            StatusCode::CONFLICT,
            "offer_match_requires_listing",
            "This Offer Match is from inventory. List the item before responding to the Offer.",
        ));
    }
    let buyer = crate::text(&found, "buyer_account_id")?;
    let listing = crate::text(&found, "listing_id")?;
    let stream = format!("marketplace.offer-seller-control-{seller}-{buyer}-{listing}");
    let facts = history(db, &stream).await?;
    let before = Declines::of(&facts, id).ok_or_else(incomplete)?;
    if before.is_known
        && let Some(first) = earlier(db, maker, &attempt).await?
    {
        return Ok(first);
    }
    let events = [event(
        DECLINED,
        before.declined(&found, seller, id, &now())?,
    )];
    let change = Append {
        stream: &stream,
        expected: Expected::Version(facts.len() as i64),
        context: &maker.context,
        events: &events,
    };
    let done = Done {
        id: id.to_owned(),
        version: facts.len() as i64 + 1,
        ..Done::default()
    };
    attempt.commit(db, maker, &[change], done).await
}

/// What a seller declined of one buyer for one listing before.
#[derive(Debug, PartialEq)]
struct Declines {
    /// The offer at hand among them.
    is_known: bool,
    /// How many were below the price of the listing.
    low: i64,
}

impl Declines {
    /// None for a history no command writes.
    fn of(facts: &[Fact], id: &str) -> Option<Self> {
        let mut before = Self {
            is_known: false,
            low: 0,
        };
        for fact in facts {
            match fact.kind.as_str() {
                DECLINED => {
                    before.is_known |= fact.payload["offerId"] == *id;
                    before.low = fact.payload["lowballDeclineCount"].as_i64()?;
                }
                MUTED | UNMUTED => {}
                _ => return None,
            }
        }
        Some(before)
    }

    /// `DeclineOfferMatch` of a match as its row says it.
    fn declined(&self, found: &Row, seller: &str, id: &str, at: &str) -> Result<Value, Stop> {
        if self.is_known {
            return Err(Stop::Refused("Offer match has already been declined."));
        }
        let said = |name: &str| found.get(name).and_then(Value::as_str).unwrap_or_default();
        let amount = |name| cents(said(name)).ok_or(Stop::Refused(NO_PRICE));
        let price = amount("price_amount")?;
        let listed = amount("listing_price_amount")?;
        let code = currency(said("price_currency_code"))?;
        if code != currency(said("listing_price_currency_code"))? {
            return Err(Stop::Refused(
                "Offer and Listing prices must use the same currency before an Offer Match is declined.",
            ));
        }
        Ok(json!({
            "sellerAccountId": seller,
            "buyerAccountId": said("buyer_account_id"),
            "listingId": js::trim(said("listing_id")),
            "productId": js::trim(said("product_id")),
            "offerId": id,
            "offerPriceAmount": written(price),
            "offerPriceCurrencyCode": code,
            "listingPriceAmount": written(listed),
            "listingPriceCurrencyCode": code,
            "declinedAt": at,
            "lowballDeclineCount": self.low + i64::from(price < listed),
            "lowballCooldownUntil": null,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::offer::tests::fact;
    use chase_sets_marketplace_managed_offer_work_runner::offer::Offer;

    fn wants() -> Value {
        json!({
            "attemptId": "a_name_of_22_characters",
            "catalogItemId": "cat_1",
            "productId": " cat_1::size:s ",
            "itemTitle": " Ray ",
            "itemSubtitle": " ",
            "selectedOptions": [{ "dimensionId": "size", "optionId": "s", "more": 1 }, null, 7, { "optionId": "x" }],
            "shippingDestinationSnapshot": {
                "name": " Ada ", "line1": "1 Road", "city": "Troy", "state": "ny", "postalCode": 12180,
                "phone": " ", "more": 1,
            },
            "priceAmount": " 10.5 ",
            "priceCurrencyCode": "usd",
            "quantityRequested": "2",
        })
    }

    fn made(change: impl Fn(&mut Value)) -> Result<Value, Stop> {
        let mut body = wants();
        change(&mut body);
        let asked = Asked::read(&body)?;
        let product = Product {
            id: "cat_1::size:s".into(),
            selection: vec![
                json!({ "dimensionId": "b", "optionId": "2" }),
                json!({ "dimensionId": "A", "optionId": "1" }),
            ],
        };
        submission(&asked, "off_1", "acc_1", product, "USD")
    }

    #[test]
    fn what_a_buyer_sends_is_hashed_as_it_was_read() {
        let asked = Asked::read(&wants()).unwrap();
        assert_eq!((asked.hash, asked.id), (None, None));
        let right = json!({
            "catalogItemId": "cat_1",
            "productId": " cat_1::size:s ",
            "itemTitle": " Ray ",
            "itemSubtitle": " ",
            "selectedOptions": [{ "dimensionId": "size", "optionId": "s" }],
            "productSummary": null,
            "shippingDestinationSnapshot": {
                "name": " Ada ", "company": null, "line1": "1 Road", "line2": null, "city": "Troy",
                "state": "ny", "postalCode": "12180", "country": "US", "phone": " ", "email": null,
            },
            "priceAmount": " 10.5 ",
            "priceCurrencyCode": "usd",
            "quantityRequested": 2.0,
        });
        assert_eq!(asked.request, right);
        let mut named = wants();
        named["offerId"] = " off_1 ".into();
        named["requestHash"] = Value::Null;
        let asked = Asked::read(&named).unwrap();
        assert_eq!(asked.request["offerId"], "off_1");
        assert_eq!(asked.hash.as_deref(), Some("null"));
        for id in [json!("lst_1"), json!(7), json!(" ")] {
            named["offerId"] = id;
            assert!(matches!(Asked::read(&named), Err(Stop::Told(_))));
        }
        for id in [json!(""), Value::Null] {
            named["offerId"] = id;
            assert_eq!(Asked::read(&named).unwrap().id, None);
        }
        // A value without a text cannot be read.
        let odd = Asked::read(&json!({ "itemTitle": { "toString": 1 } }));
        assert_eq!(odd.err(), Some(Stop::Refused(UNREADABLE)));
    }

    #[test]
    fn an_offer_names_only_what_something_can_be_stored_under() {
        let told = |field: &str, id: &str| {
            let mut body = wants();
            body["productId"] = "cat_1::size:s".into();
            body[field] = id.into();
            match Asked::read(&body).unwrap().known() {
                Err(Stop::Refused(words)) => Some(words),
                Ok(()) => None,
                told => panic!("{told:?}"),
            }
        };
        assert_eq!(told("itemTitle", "Ray"), None);
        for (field, right, wrong, words) in [
            ("offerId", "off_1", "off_ 1", "That offer ID isn't valid."),
            (
                "catalogItemId",
                "cat_2",
                " cat_1",
                "That item ID isn't valid.",
            ),
            (
                "productId",
                "cat_1::a=b|c%2,-.",
                "",
                "That product ID isn't valid.",
            ),
        ] {
            assert_eq!(told(field, right), None, "{field}");
            let told = told(field, wrong).unwrap();
            assert_eq!(told, format!("{words} Check it and try again."));
        }
    }

    #[test]
    fn an_offer_is_stored_as_it_is_read_again() {
        let offer = made(|_| {}).unwrap();
        assert_eq!(
            offer,
            json!({
                "offerId": "off_1",
                "buyerAccountId": "acc_1",
                "catalogItemId": "cat_1",
                "productId": "cat_1::size:s",
                "itemTitle": "Ray",
                "itemSubtitle": null,
                "selectedOptions": [
                    { "dimensionId": "A", "optionId": "1" }, { "dimensionId": "b", "optionId": "2" },
                ],
                "productSummary": null,
                "shippingDestinationSnapshot": {
                    "name": "Ada", "line1": "1 Road", "city": "Troy", "state": "ny", "postalCode": "12180",
                    "country": "US", "company": null, "line2": null, "phone": null, "email": null,
                    "verification": null,
                },
                "priceAmount": "10.50",
                "priceCurrencyCode": "USD",
                "quantityRequested": 2,
            })
        );
        let read = standing(&[fact(SUBMITTED, 1, offer)]).unwrap().unwrap();
        assert_eq!((read.status, read.offer.quantity), ("submitted", 2));
    }

    #[test]
    fn what_is_wrong_with_an_offer_is_told_in_its_order() {
        let wrong = |field: &'static str, value: Value| {
            let told = made(|body| {
                body[field] = value.clone();
                // Whatever comes later is wrong as well.
                if field != "quantityRequested" {
                    body["quantityRequested"] = json!(0);
                }
            });
            match told {
                Err(Stop::Refused(words)) => words,
                told => panic!("{told:?}"),
            }
        };
        let quantity = "Offer quantity requested must be a positive whole number.";
        for (field, value, words) in [
            (
                "itemTitle",
                json!(" "),
                "Offer must include an item title snapshot.",
            ),
            (
                "shippingDestinationSnapshot",
                json!("1 Road"),
                "Shipping destination name is required.",
            ),
            (
                "shippingDestinationSnapshot",
                json!({ "name": "a", "line1": "b", "city": "c", "state": "d", "postalCode": " " }),
                "Shipping destination postal code is required.",
            ),
            ("priceAmount", json!("-1"), NO_PRICE),
            ("priceAmount", json!("1.005"), NO_PRICE),
            (
                "priceAmount",
                json!("0.00"),
                "Offer price amount must be greater than zero.",
            ),
            ("quantityRequested", json!("ten"), quantity),
            ("quantityRequested", json!(1.5), quantity),
            ("quantityRequested", json!(-1), quantity),
            (
                "quantityRequested",
                json!(2_147_483_648_i64),
                "Offer quantity requested must be at most 2147483647.",
            ),
        ] {
            assert_eq!(wrong(field, value), words, "{field}");
        }
        for (sent, code) in [
            (" usd ", Some("USD")),
            ("us", None),
            ("u$d", None),
            ("", None),
        ] {
            assert_eq!(currency(sent).ok().as_deref(), code, "{sent}");
        }
        assert!(has_nul(&json!({ "a": ["b", "c\u{0}"] })));
        assert!(!has_nul(&json!({ "a": ["b", 1, null] })));
    }

    fn managed(status: &'static str) -> Standing {
        Standing {
            offer: Offer {
                id: "off_1".into(),
                buyer: "acc_1".into(),
                catalog_item: "cat_1".into(),
                product: "prd_1".into(),
                options: json!([{ "dimensionId": "a", "optionId": "b" }]),
                quantity: 2,
                price: "10.00".into(),
                currency: Some("USD".into()),
                policy: Some("bop_1".into()),
                open: status == "submitted",
                version: 4,
                ..Offer::default()
            },
            status,
        }
    }

    fn policy() -> Policy {
        let mut policy = Policy::read(&[]).unwrap();
        policy.id = Some("bop_1".into());
        policy.buyer = Some("acc_1".into());
        policy.status = "active";
        policy.authority = json!({
            "currency": "USD",
            "offers": [{
                "offerId": "off_1",
                "catalogItemId": "cat_1",
                "productId": "prd_1",
                "quantity": 2,
                "selectedOptions": [{ "dimensionId": "a", "optionId": "b" }],
                "maximumUnitItemAmount": "12.00",
            }],
        });
        policy
    }

    #[test]
    fn an_offer_keeps_to_the_policy_it_follows() {
        let priced = |policy: &Policy, standing: &Standing, amount: &str, code: &str| {
            repriced(standing, Some(policy), "acc_1", amount, code)
        };
        let right = priced(&policy(), &managed("submitted"), " 12 ", "usd");
        assert_eq!(right, Ok(Some(("12.00".into(), "USD".into()))));
        let same = priced(&policy(), &managed("submitted"), "10", "USD");
        assert_eq!(same, Ok(None));
        type Change = fn(&mut Policy, &mut Standing);
        let cases: [(Change, &str); 9] = [
            (
                |policy, _| policy.status = "paused",
                "Only active policies admit managed changes or acceptance.",
            ),
            (
                |policy, _| policy.authority["offers"] = json!([]),
                "Offer is outside authorized policy scope.",
            ),
            (
                |policy, _| policy.id = Some("bop_2".into()),
                "Offer is outside authorized policy scope.",
            ),
            (
                |policy, _| policy.buyer = Some("acc_2".into()),
                "Offer selection is unavailable.",
            ),
            (
                |_, standing| standing.status = "paused",
                "Only submitted Offers can be selected.",
            ),
            (
                |_, standing| standing.offer.currency = None,
                "Offer currency must match policy currency.",
            ),
            (
                |_, standing| standing.offer.quantity = 3,
                "Offer scope and quantity must match exactly.",
            ),
            (
                |_, standing| standing.offer.options = json!([]),
                "Offer options must match exactly.",
            ),
            (
                |_, standing| standing.offer.price = "12.01".into(),
                "Current unit item amount exceeds the buyer maximum.",
            ),
        ];
        for (change, words) in cases {
            let (mut policy, mut standing) = (policy(), managed("submitted"));
            change(&mut policy, &mut standing);
            // It is refused as it stands, whatever is asked for.
            let told = priced(&policy, &standing, "none", "none");
            assert_eq!(told, Err(Stop::Refused(words)));
        }
        for (amount, code, words) in [
            ("none", "none", NO_PRICE),
            ("5", "none", NO_CURRENCY),
            ("5", "CAD", "Offer currency must match policy currency."),
            (
                "12.01",
                "USD",
                "Current unit item amount exceeds the buyer maximum.",
            ),
        ] {
            let told = priced(&policy(), &managed("submitted"), amount, code);
            assert_eq!(told, Err(Stop::Refused(words)), "{amount} {code}");
        }
    }

    #[test]
    fn a_price_is_changed_by_the_buyer_while_the_offer_is_open() {
        let free = |status| {
            let mut standing = managed(status);
            standing.offer.policy = None;
            standing
        };
        let priced = |status, buyer, amount| repriced(&free(status), None, buyer, amount, "USD");
        for status in ["submitted", "paused"] {
            let told = priced(status, "acc_1", "9");
            assert_eq!(told, Ok(Some(("9.00".into(), "USD".into()))));
        }
        let ended = "Only open or paused Offers can change price.";
        assert_eq!(priced("withdrawn", "acc_2", "x"), Err(Stop::Refused(ended)));
        let other = "Only the Offer's buyer can change its price.";
        assert_eq!(priced("paused", "acc_2", "x"), Err(Stop::Refused(other)));
        assert_eq!(priced("paused", "acc_1", "x"), Err(Stop::Refused(NO_PRICE)));
        // One from before offers had a currency gets it.
        let mut old = free("submitted");
        old.offer.currency = None;
        let told = repriced(&old, None, "acc_1", "10", "USD");
        assert_eq!(told, Ok(Some(("10.00".into(), "USD".into()))));
    }

    #[test]
    fn a_seller_declines_an_offer_once_and_low_ones_are_counted() {
        let found = json!({
            "buyer_account_id": "acc_1",
            "listing_id": "lst_1",
            "product_id": "prd_1",
            "price_amount": "9.00",
            "price_currency_code": "USD",
            "listing_price_amount": "10.00",
            "listing_price_currency_code": "USD",
        });
        let found = found.as_object().unwrap();
        let none = Declines::of(&[], "off_1").unwrap();
        let first = none.declined(found, "acc_2", "off_1", "2026-12-01T00:00:00.000Z");
        let first = first.unwrap();
        assert_eq!(first["lowballDeclineCount"], 1);
        assert_eq!(first["offerPriceAmount"], "9.00");
        let history = [
            fact(DECLINED, 1, first),
            fact(MUTED, 2, json!({})),
            fact(UNMUTED, 3, json!({})),
        ];
        let again = Declines::of(&history, "off_1").unwrap();
        let told = again.declined(found, "acc_2", "off_1", "");
        let words = "Offer match has already been declined.";
        assert_eq!(told, Err(Stop::Refused(words)));
        let other = Declines::of(&history, "off_2").unwrap();
        let mut fair = found.clone();
        fair["price_amount"] = "10.00".into();
        let told = other.declined(&fair, "acc_2", "off_2", "").unwrap();
        assert_eq!(told["lowballDeclineCount"], 1);
        fair["listing_price_currency_code"] = "CAD".into();
        assert!(other.declined(&fair, "acc_2", "off_2", "").is_err());
        assert_eq!(Declines::of(&[fact("x", 1, json!({}))], "off_1"), None);
    }

    #[test]
    fn a_refusal_has_the_status_of_its_kind() {
        let status = |stop| refused(stop).unwrap().status.as_u16();
        assert_eq!(status(Stop::Attempt(Trouble::Unnamed)), 400);
        assert_eq!(status(Stop::Attempt(Trouble::Reused)), 409);
        assert_eq!(status(Stop::Attempt(Trouble::Unmatched)), 409);
        assert_eq!(status(incomplete()), 409);
        assert_eq!(status(away()), 409);
        assert_eq!(status(too_many()), 400);
        assert_eq!(status(Stop::Overtaken), 409);
        assert!(refused(odd()).is_err());
    }
}
