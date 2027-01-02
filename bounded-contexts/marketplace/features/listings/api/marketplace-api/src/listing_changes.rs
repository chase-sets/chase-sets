//! What a seller changes of one listing: its price, how many units a buyer can have, the number of its
//! card's certificate, and whether it is on sale. The routes of `route.ts` and the commands of `runtime.ts`
//! behind them.

use crate::{
    NAME,
    attempts::is_id,
    changes::{Maker, REJECTED, currency, either, fields, is_closed, sent, text_of},
    commands::{self, Misnamed, Name},
    evidence::{self, Unjudged},
    is_object,
    listing::{self, CREATED},
    previews,
    streams::History,
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{
    AppendIdentified, Expected, Pool, StoreError, Stored, append_identified,
};
use chase_sets_marketplace_inventory_supply_runner::{
    listing::{Listing, PAUSED, PUBLISHED, SELLER, STREAM, Status},
    policy::Digits,
};
use chase_sets_marketplace_listing_command_runner::{
    Decision, Key, Price,
    attempt::{Attempt, CERTIFICATION, PAUSE, PURCHASE_LIMITS, WITHDRAW},
    certificate,
    engine::pause,
    fits,
    price::{self, CAPPED},
};
use chase_sets_owner_writes::{
    self as owner_writes, Failure, Finished, OwnerWrite, Write, predicate,
};
use chase_sets_projection_runner::{Fact, js};
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};
use std::borrow::Cow;

const LIMITED: &str = "marketplace.listing.purchase-limits-updated";
const CERTIFIED: &str = "marketplace.listing.certification-number-set";
const WITHDRAWN: &str = "marketplace.listing.withdrawn";
const ACTIVATED: &str = "marketplace.listing.channel-activated";

/// `listingPredicateEvents`, of those stored here: Pricing decides on what they say.
const DECIDED_ON: [&str; 3] = [price::UPDATED, PAUSED, WITHDRAWN];

/// `decidedAgainOnConflict`
const PASSES: usize = 5;

/// What a route does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Price,
    Limit,
    Certify,
    Pause,
    Withdraw,
}

/// The most units of an order, of a day and of a customer.
pub type Limits = [Option<f64>; 3];

/// What its caller asks for.
#[derive(Debug, PartialEq)]
enum Asked {
    Price(Price),
    Limit(Limits),
    Certify(String),
    Pause,
    Withdraw,
}

/// `listingErrorContract`, for what the changes of a listing refuse.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Refused {
    Field,
    Currency,
    /// The fee is more than the price.
    Fee,
    Certificate,
    Rejected,
    Misnamed(Misnamed),
    Address,
    /// What a page shows of the item is not what there is of it.
    Snapshot,
    /// Nothing says how large the item is.
    Unmeasured,
    /// Where the item is has no whole address to send it from.
    Unplaced,
    /// Catalog's facts of the item have not all arrived.
    Loading,
    Missing,
    /// The item is not in stock at all.
    NoItem,
    /// Not as many are left as would be on sale.
    Full,
    SoldOut,
    /// The item may sell in a listing outside Chase Sets.
    Elsewhere,
    /// Nothing says whether it may.
    Unknown,
    Uncertified,
}

impl Refused {
    /// The same refusal with its reason. A route says only that it is one, and an agent is told why.
    pub fn because(self, why: impl Into<Cow<'static, str>>) -> Stop {
        Stop::Because(self, why.into())
    }

    fn told(self) -> Answer {
        let status = match self {
            Self::SoldOut
            | Self::Elsewhere
            | Self::Uncertified
            | Self::Unmeasured
            | Self::Unplaced
            | Self::Loading => StatusCode::CONFLICT,
            Self::Unknown => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::BAD_REQUEST,
        };
        let (code, words) = match self {
            Self::Field => (
                "listing_request_unknown_field",
                "Remove unrecognized fields and try again.",
            ),
            Self::Currency => (
                "listing_price_currency_invalid",
                "Choose a valid three-letter currency code.",
            ),
            Self::Fee => return previews::below_fee(),
            Self::Certificate => (
                "listing_certification_number_invalid",
                "Enter a certification number in the format Chase Sets accepts for this grading company.",
            ),
            Self::Rejected => ("listing_command_rejected", REJECTED),
            Self::Misnamed(misnamed) => return misnamed.told(),
            Self::Address => return previews::misnamed(),
            Self::Snapshot => (
                "listing_inventory_snapshot_invalid",
                "Check the inventory details and try again.",
            ),
            Self::Unmeasured => ("listing_shipping_measure_missing", UNMEASURED),
            Self::Unplaced => ("listing_ship_from_address_missing", UNPLACED),
            Self::Loading => (LOADING, STILL_LOADING),
            Self::Missing => return listing::not_found(),
            Self::NoItem => return previews::missing(),
            Self::Full => ("listing_quantity_exceeds_stock", FULL),
            Self::SoldOut => ("listing_quantity_sold", SOLD_OUT),
            Self::Elsewhere => ("listing_listed_elsewhere", ELSEWHERE),
            Self::Unknown => ("listing_outside_check_unavailable", UNKNOWN),
            Self::Uncertified => (
                "listing_certification_number_required",
                "Add a certification number before publishing this Listing.",
            ),
        };
        Answer::error(status, code, words)
    }
}

const UNMEASURED: &str = "We don't have a shipping size for this product yet, so it can't be listed. \
    Contact support so we can add it.";
const UNPLACED: &str = "This item's storage location has no complete address, so it can't be listed. \
    Complete the address on your storage locations page, then try again.";
/// `ListingItemDetailsLoadingError`, as each request that meets it tells it.
pub const LOADING: &str = "listing_item_details_loading";
pub const STILL_LOADING: &str = "We're still loading this item's details. Nothing was changed. Try again in a \
    few minutes.";
const FULL: &str = "You don't have enough stock for this. Active listings of the same item can't offer more \
    than you have in total. Lower the quantity or add stock, then try again.";
const ELSEWHERE: &str = "This card came from one of your eBay listings, and it could sell there too. Move \
    that listing to Chase Sets first. If the listing has ended or eBay isn't connected, open Channels and \
    check your cards.";
const UNKNOWN: &str = "We couldn't check whether this card can still sell on eBay, so it wasn't published. \
    Try again in a few minutes.";
const SOLD_OUT: &str = "Every unit you offered here has sold. Set how many are for sale now to put this \
    listing back on sale.";

/// Why a change was not made.
#[derive(Debug, PartialEq)]
pub enum Stop {
    Refused(Refused),
    Because(Refused, Cow<'static, str>),
    /// A refusal that says more than its words.
    Told(Answer),
    /// Another writer was first.
    Overtaken,
    /// A request rests on the listing whose end nobody can say yet. Nothing was stored.
    Awaited(&'static str),
    /// The COMMIT got no answer in time. All of it may be stored, and the listing tells once it is read again.
    Unanswered(Failed),
    Failed(Failed),
}

impl Stop {
    /// Another writer was first, or the request that rests on the listing may have ended by now, so it can be
    /// decided again. One whose COMMIT got no answer can't: it may be stored, also a moment later, and deciding
    /// again could refuse what was done.
    pub const fn is_passing(&self) -> bool {
        matches!(self, Self::Overtaken | Self::Awaited(_))
    }
}

impl From<Refused> for Stop {
    fn from(refused: Refused) -> Self {
        Self::Refused(refused)
    }
}

impl From<Misnamed> for Stop {
    fn from(misnamed: Misnamed) -> Self {
        Self::Refused(Refused::Misnamed(misnamed))
    }
}

impl From<Failed> for Stop {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

impl From<Unjudged> for Stop {
    fn from(why: Unjudged) -> Self {
        match why {
            Unjudged::Loading => Refused::Loading.into(),
            Unjudged::Failed(failed) => failed.into(),
        }
    }
}

impl From<StoreError> for Stop {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Conflict => Self::Overtaken,
            error => Self::Failed(error.into()),
        }
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Conflict(why) => Self::Awaited(why),
            Failure::TimedOut(owner_writes::Step::Commit) => {
                Self::Unanswered(Failed(failure.to_string()))
            }
            failure => Self::Failed(Failed(failure.to_string())),
        }
    }
}

/// One of the changes, of the listing `id` of the session's account.
pub async fn change(
    db: &Pool,
    maker: &Maker,
    step: Step,
    id: &str,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match step {
        Step::Certify => sent(body).await.map(Option::unwrap_or_default),
        _ => fields(body).await,
    };
    let body = match body {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    changed(made(db, maker, step, id, headers, &body).await)
}

/// What is told of a change to one listing. Whoever comes after another change, or while nobody can say what
/// became of one, can look at the listing and ask again.
pub fn changed(made: Result<Answer, Stop>) -> Result<Answer, Failed> {
    match made {
        Err(Stop::Overtaken | Stop::Awaited(_)) => Ok(commands::overtaken()),
        made => answered(made),
    }
}

/// The same of a new listing and of many at once, where that is a failure.
pub fn answered(made: Result<Answer, Stop>) -> Result<Answer, Failed> {
    match made {
        Ok(answer) | Err(Stop::Told(answer)) => Ok(answer),
        Err(Stop::Refused(refused) | Stop::Because(refused, _)) => Ok(refused.told()),
        Err(Stop::Overtaken) => Err(StoreError::Conflict.into()),
        Err(Stop::Awaited(why)) => Err(Failed(why.into())),
        Err(Stop::Unanswered(failed) | Stop::Failed(failed)) => Err(failed),
    }
}

/// The same for a body that was read. The events of the change are recorded for its answer.
pub async fn made(
    db: &Pool,
    maker: &Maker,
    step: Step,
    id: &str,
    headers: &HeaderMap,
    body: &Value,
) -> Result<Answer, Stop> {
    let asked = Asked::read(step, id, body)?;
    let name = Name::read(headers, body)?;
    let attempt = asked.attempt(maker.account(), &name.key, id);
    let attempt = attempt.ok_or_else(|| Failed("a listing no attempt can name".into()))?;
    name.is_of(&attempt)?;
    let mut passes = match step {
        Step::Certify => PASSES,
        _ => 1,
    };
    let done = loop {
        passes -= 1;
        match once(db, maker, &asked, id, &name.key, &attempt).await {
            Err(stop) if passes > 0 && stop.is_passing() => {}
            done => break done?,
        }
    };
    maker.commits.record(NAME, done.earlier.as_slice());
    let status = asked.status();
    Ok(Answer::ok(
        json!({ "id": id, "version": done.version, "status": status }),
    ))
}

/// What came of a change that was not refused.
pub struct Done {
    /// The version the listing has then.
    pub version: i64,
    /// It was so already, and nothing was stored.
    pub is_no_op: bool,
    /// The last event of an earlier send that stored it. Only an answer of the listing alone names it.
    earlier: Option<Stored>,
}

impl Done {
    fn at(version: i64) -> Self {
        Self {
            version,
            is_no_op: false,
            earlier: None,
        }
    }

    fn earlier(last: Stored) -> Self {
        let done = Self::at(last.version);
        Self {
            earlier: Some(last),
            ..done
        }
    }
}

/// A listing among many that go off sale, for good or not. None for an id no attempt can name.
pub fn off_sale(is_for_good: bool, account: &str, key: &Key, id: &str) -> Option<Attempt> {
    off(is_for_good).attempt(account, key, id)
}

fn off(is_for_good: bool) -> Asked {
    match is_for_good {
        true => Asked::Withdraw,
        false => Asked::Pause,
    }
}

/// Takes it off sale.
pub async fn take_off_sale(
    db: &Pool,
    maker: &Maker,
    is_for_good: bool,
    id: &str,
    key: &Key,
    attempt: &Attempt,
) -> Result<Done, Stop> {
    once(db, maker, &off(is_for_good), id, key, attempt).await
}

/// `runBoundListingAttempt`
async fn once(
    db: &Pool,
    maker: &Maker,
    asked: &Asked,
    id: &str,
    key: &Key,
    attempt: &Attempt,
) -> Result<Done, Stop> {
    let (account, stream) = (maker.account(), format!("{STREAM}{id}"));
    let (history, earlier) = commands::begun(db, account, key, id, attempt, &stream).await?;
    if let Some(last) = earlier {
        return Ok(Done::earlier(last));
    }
    let listing = listing::folded(&history.facts, id)?;
    let listing = listing.filter(|listing| listing.account == account);
    let listing = listing.ok_or(Refused::Missing)?;
    let formats = match asked {
        Asked::Certify(_) => formats(db, &history, &listing).await?,
        _ => Vec::new(),
    };
    let version = history.facts.len() as i64;
    let Some(event) = asked.decide(&history.facts, &listing, &formats)? else {
        return Ok(Done {
            is_no_op: true,
            ..Done::at(version)
        });
    };
    match stored(db, maker, id, &stream, version, attempt, event).await {
        Ok(stored) => {
            maker.commits.record(NAME, &stored);
            Ok(Done::at(version + stored.len() as i64))
        }
        Err(stop) => match commands::stored_after_all(db, &stream, attempt).await {
            Some(last) => Ok(Done::earlier(last)),
            None => Err(stop),
        },
    }
}

pub async fn stored(
    db: &Pool,
    maker: &Maker,
    id: &str,
    stream: &str,
    version: i64,
    attempt: &Attempt,
    event: Event,
) -> Result<Vec<Stored>, Stop> {
    let is_decided_on = DECIDED_ON.contains(&event.0);
    let events = commands::identified(attempt, vec![event]);
    let append = AppendIdentified {
        stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events: &events,
    };
    if !is_decided_on {
        let mut session = db.session().await.map_err(Failed::from)?;
        let stored = append_identified(&mut session, &[append]).await?;
        return Ok(stored.into_iter().flatten().collect());
    }
    closing(db, id, &[append]).await
}

/// Stores what Pricing decides on: with it end the requests that rest on the listing `id` as it was.
pub async fn closing(
    db: &Pool,
    id: &str,
    appends: &[AppendIdentified<'_>],
) -> Result<Vec<Stored>, Stop> {
    let predicates = [predicate("repricing-listing", &[id])];
    let work = async |write: &mut Write| -> Result<Vec<Stored>, Stop> {
        write.enroll(&predicates).await?;
        let stored = append_identified(&mut write.session, appends).await?;
        Ok(stored.into_iter().flatten().collect())
    };
    // Marketplace keeps the requests that decide on its listings itself.
    let mut writes = OwnerWrite::new(db, Some(db));
    loop {
        let mut write = writes.begin().await?;
        let done = work(&mut write).await;
        if let Finished::Done(stored) = writes.finish(write, done).await? {
            return Ok(stored);
        }
    }
}

pub type Event = (&'static str, Value);

impl Asked {
    fn read(step: Step, id: &str, body: &Value) -> Result<Self, Stop> {
        let known: &[&str] = match step {
            Step::Price => &[
                "priceAmount",
                "priceCurrencyCode",
                "feeQuoteFingerprint",
                "idempotencyKey",
                "requestHash",
            ],
            Step::Certify => &["certificationNumber", "idempotencyKey", "requestHash"],
            _ => &[],
        };
        // The others have no list of fields.
        if !known.is_empty() && !(body.is_object() && is_closed(body, known)) {
            return Err(Refused::Field.into());
        }
        let code = body.get("priceCurrencyCode");
        if step == Step::Price && currency(code).is_none() {
            return Err(Refused::Currency.into());
        }
        if !is_id(id) {
            return Err(Refused::Address.into());
        }
        Ok(match step {
            Step::Price => {
                let amount = coerce::text(body.get("priceAmount"));
                Self::Price(Price {
                    listing: id.into(),
                    amount: amount.ok_or_else(|| Failed("a price has no text".into()))?,
                    currency: text_of(body, "priceCurrencyCode")
                        .unwrap_or_default()
                        .into(),
                })
            }
            Step::Limit => Self::Limit(limits(body)?),
            Step::Certify => {
                let number = text_of(body, "certificationNumber").unwrap_or_default();
                Self::Certify(number.into())
            }
            Step::Pause => Self::Pause,
            Step::Withdraw => Self::Withdraw,
        })
    }

    /// What it is called once it is done.
    fn status(&self) -> &'static str {
        match self {
            Self::Price(_) => "price-updated",
            Self::Limit(_) => "purchase-limits-updated",
            Self::Certify(_) => "certification-number-set",
            Self::Pause => "paused",
            Self::Withdraw => "withdrawn",
        }
    }

    /// The change under its name, with what `marketplaceListingCanonicalRequest` makes of it.
    fn attempt(&self, account: &str, key: &Key, id: &str) -> Option<Attempt> {
        let (mutation, name, value) = match self {
            Self::Price(price) => return Attempt::price(account, key, price),
            Self::Limit(limits) => (&PURCHASE_LIMITS, "purchaseLimits", kept(limits)),
            Self::Certify(number) => (
                &CERTIFICATION,
                "certificationNumber",
                number.as_str().into(),
            ),
            Self::Pause => (&PAUSE, "reason", SELLER.into()),
            Self::Withdraw => (&WITHDRAW, "listingId", id.into()),
        };
        let mut request = json!({ "listingId": id });
        request[name] = value;
        Attempt::listing(mutation, account, key, id, &request)
    }

    /// The event of it, or none where the listing is so already.
    fn decide(
        &self,
        facts: &[Fact],
        listing: &Listing,
        formats: &[Digits],
    ) -> Result<Option<Event>, Stop> {
        let is_withdrawn = listing.status == Status::Withdrawn;
        match self {
            Self::Price(asked) => {
                if !listing.native {
                    return Err(Refused::Rejected.because(price::CHANNEL_ONLY));
                }
                priced(&asked.amount)?;
                // Each unit keeps the terms it was listed at, so the terms in force are not asked.
                let payload = price::decide(facts, &listing.account, asked, Ok(()));
                Ok(payload
                    .map_err(undecided)?
                    .map(|data| (price::UPDATED, data)))
            }
            Self::Limit(limits) => {
                if !listing.native || is_withdrawn || !fit(limits, listing.cap) {
                    return Err(Refused::Rejected.into());
                }
                let limits = kept(limits);
                let is_so = limits == in_force(facts);
                let data = json!({ "purchaseLimits": limits });
                Ok((!is_so).then_some((LIMITED, data)))
            }
            Self::Certify(number) => {
                if is_withdrawn || !awaits_number(facts) {
                    return Err(Refused::Rejected.into());
                }
                let number = numbered(number, formats)?;
                Ok(Some((CERTIFIED, json!({ "certificationNumber": number }))))
            }
            Self::Pause => {
                let paused = pause(listing, SELLER).map_err(undecided)?;
                Ok(paused.map(|data| (PAUSED, data)))
            }
            Self::Withdraw if is_withdrawn => Err(Refused::Rejected.into()),
            Self::Withdraw => Ok(Some((WITHDRAWN, json!({})))),
        }
    }
}

/// `normalizePriceAmount`: whether a price is one.
pub fn priced(amount: &str) -> Result<(), Stop> {
    if previews::is_price(amount) {
        return Ok(());
    }
    price::check(amount).map_err(undecided)?;
    Err(Refused::Rejected.into())
}

/// Terms nobody can work a price out by fail, and say which account they are of in no answer.
pub fn undecided(decision: Decision) -> Stop {
    match decision {
        Decision::Refused(words) if words == price::BELOW_FEE => Refused::Fee.into(),
        Decision::Refused(words) if words != price::TERMS => Refused::Rejected.because(words),
        _ => Failed("a listing's change could not be decided".into()).into(),
    }
}

/// `parsePurchaseLimits`
pub fn limits(body: &Value) -> Result<Limits, Failed> {
    let own = &body["purchaseLimits"];
    let from = if is_object(own) { own } else { body };
    Ok([
        most(either(from, "maxUnitsPerOrder", "max_units_per_order"))?,
        most(either(from, "maxUnitsPerDay", "max_units_per_day"))?,
        most(either(
            from,
            "maxUnitsPerCustomerAccount",
            "max_units_per_customer_account",
        ))?,
    ])
}

/// `parseLimitValue`: what is no number is no limit.
fn most(value: Option<&Value>) -> Result<Option<f64>, Failed> {
    let Some(value) = value.filter(|value| **value != "") else {
        return Ok(None);
    };
    let number = coerce::number(value).ok_or_else(|| Failed("a limit has no number".into()))?;
    Ok(Some(number).filter(|number| number.is_finite()))
}

pub const LIMITS: [&str; 3] = [
    "maxUnitsPerOrder",
    "maxUnitsPerDay",
    "maxUnitsPerCustomerAccount",
];

/// Limits as an event and a request name them.
pub fn kept(limits: &Limits) -> Value {
    LIMITS.into_iter().zip(limits.map(number)).collect()
}

/// A number, or none, as JavaScript writes it.
pub fn number(number: Option<f64>) -> Value {
    let is_whole = |number: &f64| number.fract() == 0.0 && number.abs() < crate::SAFE;
    match number {
        Some(whole) if is_whole(&whole) => json!(whole as i64),
        number => json!(number),
    }
}

/// `normalizePurchaseLimits`: whether each is a number of units the listing has, and none is over the next.
pub fn fit(limits: &Limits, cap: i64) -> bool {
    misfit(limits, cap).is_none()
}

/// Why they are none.
pub fn misfit(limits: &Limits, cap: i64) -> Option<String> {
    let names = ["order", "day", "customer account"].map(|of| format!("aximum units per {of}"));
    for (limit, name) in limits.iter().zip(&names) {
        let Some(limit) = limit else { continue };
        if limit.fract() != 0.0 || *limit < 1.0 {
            return Some(format!("M{name} must be a positive whole number."));
        }
        if *limit > cap as f64 {
            return Some(format!("M{name} cannot exceed the listing quantity cap."));
        }
    }
    let over = [(0, 1), (1, 2), (0, 2)].into_iter().find(|(one, next)| {
        let both = limits[*one].zip(limits[*next]);
        both.is_some_and(|(one, next)| one > next)
    });
    over.map(|(one, next)| format!("M{} cannot exceed m{}.", names[one], names[next]))
}

/// The limits a listing has now.
pub fn in_force(facts: &[Fact]) -> Value {
    let mut limits = kept(&[None; 3]);
    for fact in facts {
        let given = fact.payload.get("purchaseLimits");
        let given = given.filter(|given| !given.is_null()).cloned();
        match fact.kind.as_str() {
            CREATED => limits = given.unwrap_or_else(|| kept(&[None; 3])),
            LIMITED | CAPPED => limits = given.unwrap_or(limits),
            _ => {}
        }
    }
    limits
}

/// A listing's events since it was created last.
fn since_created(facts: &[Fact]) -> &[Fact] {
    let created = facts.iter().rposition(|fact| fact.kind == CREATED);
    &facts[created.unwrap_or_default()..]
}

fn is_graded(facts: &[Fact]) -> bool {
    let created = since_created(facts).first();
    created.is_some_and(|fact| fact.payload["gradedCard"].is_object())
}

fn was(facts: &[Fact], kind: &str) -> bool {
    since_created(facts).iter().any(|fact| fact.kind == kind)
}

/// Whether a listing is of a graded card and was never on sale anywhere.
fn awaits_number(facts: &[Fact]) -> bool {
    is_graded(facts) && !was(facts, PUBLISHED) && !was(facts, ACTIVATED)
}

/// What the number of a listing's certificate has to be. Only one that may take a number asks the policy.
async fn formats(db: &Pool, history: &History, listing: &Listing) -> Result<Vec<Digits>, Stop> {
    let facts = &history.facts;
    if !is_graded(facts) || was(facts, PUBLISHED) || listing.status == Status::Withdrawn {
        return Ok(Vec::new());
    }
    let said = [
        listing.catalog_item.as_deref(),
        listing.product.as_deref(),
        listing.amount().map_err(listing::unread)?,
    ];
    if said.iter().any(|said| said.is_none_or(str::is_empty)) {
        return Err(Refused::Rejected.into());
    }
    Ok(evidence::certificates(db, listing).await?)
}

/// `normalizeCertificationNumber`, and the length of a number a seller types.
fn numbered(typed: &str, formats: &[Digits]) -> Result<String, Refused> {
    let number = certificate(&json!({ "certificationNumber": typed }));
    let number = number.map_err(|_| Refused::Certificate)?;
    let is_one = !number.is_empty()
        && fits(&number, formats).is_ok()
        && js::length(&number) <= 128
        && number.chars().count() <= 64;
    is_one.then_some(number).ok_or(Refused::Certificate)
}

/// What each refusal is called in `listingErrorContract`, and how it is told.
#[cfg(test)]
pub fn told() -> [(&'static str, Answer); 16] {
    [
        ("unknown-field", Refused::Field),
        ("price-currency-invalid", Refused::Currency),
        ("price-below-fee", Refused::Fee),
        ("certification-number-invalid", Refused::Certificate),
        ("command-rejected", Refused::Rejected),
        ("id-invalid", Refused::Address),
        ("inventory-snapshot-invalid", Refused::Snapshot),
        ("shipping-measure-missing", Refused::Unmeasured),
        ("item-details-loading", Refused::Loading),
        ("listing-not-found", Refused::Missing),
        ("inventory-item-not-found", Refused::NoItem),
        ("quantity-exceeds-stock", Refused::Full),
        ("quantity-sold", Refused::SoldOut),
        ("certification-number-required", Refused::Uncertified),
        ("listed-elsewhere", Refused::Elsewhere),
        ("outside-listing-unavailable", Refused::Unknown),
    ]
    .map(|(name, refused)| (name, refused.told()))
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::{
        commands::tests::{ACCOUNT, NAME as KEY},
        listing::tests::{created, facts},
    };

    pub const ID: &str = "lst_1";

    fn read(step: Step, body: Value) -> Result<Asked, Stop> {
        Asked::read(step, ID, &body)
    }

    fn costs(amount: &str) -> Value {
        json!({ "priceAmount": amount, "priceCurrencyCode": "usd" })
    }

    /// A listing with these changes to how it was created, and these events after that.
    pub fn history(changed: &[(&str, Value)], events: &[(&str, Value)]) -> Vec<Fact> {
        let terms = json!({
            "marketplaceSalesFeePercentageBps": 1000,
            "marketplaceSalesFeeFixedAmount": "0.50",
            "marketplaceSalesFeeCapAmount": null,
            "shippingAllowancePercentageBps": 500,
            "termsScheduleId": "sch_1",
            "termsAgreementId": null,
            "termsResolvedAt": "2026-12-01T00:00:00.000Z",
        });
        let mut data = created();
        data["feeLocks"] = json!([{ "unitCount": 2, "terms": terms }]);
        for (name, value) in changed {
            data[*name] = value.clone();
        }
        let first = [("created", data)];
        facts(
            &first
                .into_iter()
                .chain(events.iter().cloned())
                .collect::<Vec<_>>(),
        )
    }

    fn decided(asked: &Asked, facts: &[Fact], formats: &[Digits]) -> Result<Option<Event>, Stop> {
        let listing = listing::folded(facts, ID).unwrap().unwrap();
        asked.decide(facts, &listing, formats)
    }

    #[test]
    fn what_took_too_long_is_a_failure_and_not_decided_again() {
        use owner_writes::Step;
        for step in [Step::Connection, Step::Query, Step::Commit] {
            let stop = Stop::from(Failure::TimedOut(step));
            assert!(!stop.is_passing());
            assert!(changed(Err(stop)).is_err());
        }
        assert!(Stop::Overtaken.is_passing());
        assert!(Stop::from(Failure::Conflict("waits")).is_passing());
    }

    fn rejected<T>() -> Result<T, Stop> {
        Err(Stop::Refused(Refused::Rejected))
    }

    fn because<T>(why: &'static str) -> Result<T, Stop> {
        Err(Refused::Rejected.because(why))
    }

    #[test]
    fn a_route_says_a_refusal_without_its_reason() {
        let plain = answered(rejected()).unwrap();
        assert_eq!(answered(because("A reason.")).unwrap(), plain);
        assert_eq!(plain.body["error"]["message"], REJECTED);
    }

    #[test]
    fn what_is_wrong_first_is_told_first() {
        let long = "a".repeat(1025);
        for (step, id, body, why) in [
            (Step::Price, "a b", json!({ "price": 1 }), Refused::Field),
            (Step::Price, "a b", json!({}), Refused::Currency),
            (Step::Price, "a b", costs("ten"), Refused::Address),
            (Step::Certify, "a b", Value::Null, Refused::Field),
            (Step::Certify, "a b", json!([]), Refused::Field),
            (Step::Certify, "a b", json!({ "number": 1 }), Refused::Field),
            (Step::Certify, "a b", json!({}), Refused::Address),
            (Step::Limit, "", json!({ "other": 1 }), Refused::Address),
            (Step::Pause, &long, json!({ "other": 1 }), Refused::Address),
        ] {
            let told = Asked::read(step, id, &body);
            assert_eq!(told, Err(Stop::Refused(why)), "{step:?} {body}");
        }
    }

    #[test]
    fn limits_are_read_as_javascript_reads_them() {
        for (body, limits) in [
            (json!({}), [None; 3]),
            (
                json!({ "maxUnitsPerOrder": " 0x2 ", "maxUnitsPerDay": "", "max_units_per_day": 3 }),
                [Some(2.0), None, None],
            ),
            (
                json!({ "purchaseLimits": { "max_units_per_day": 1.5 }, "maxUnitsPerOrder": 1 }),
                [None, Some(1.5), None],
            ),
            (
                json!({ "purchaseLimits": [], "maxUnitsPerOrder": 1 }),
                [None; 3],
            ),
            (
                json!({ "purchaseLimits": "x", "maxUnitsPerCustomerAccount": true, "maxUnitsPerOrder": "ten" }),
                [None, None, Some(1.0)],
            ),
        ] {
            assert_eq!(read(Step::Limit, body).unwrap(), Asked::Limit(limits));
        }
        let told = js::stringify(&kept(&[Some(2.0), Some(1.5), None]));
        let same =
            r#"{"maxUnitsPerOrder":2,"maxUnitsPerDay":1.5,"maxUnitsPerCustomerAccount":null}"#;
        assert_eq!(told, same);
    }

    #[test]
    fn limits_fit_the_units_there_are_and_each_other() {
        for (limits, is_fit) in [
            ([None, None, None], true),
            ([Some(1.0), Some(2.0), Some(3.0)], true),
            ([Some(3.0), None, Some(3.0)], true),
            ([Some(3.0), None, Some(2.0)], false),
            ([Some(2.0), Some(1.0), None], false),
            ([None, Some(4.0), None], false),
            ([Some(0.0), None, None], false),
            ([Some(1.5), None, None], false),
        ] {
            assert_eq!(fit(&limits, 3), is_fit, "{limits:?}");
        }
        for (limits, why) in [
            (
                [Some(4.0), Some(0.0), None],
                "Maximum units per order cannot exceed the listing quantity cap.",
            ),
            (
                [Some(3.0), Some(0.5), None],
                "Maximum units per day must be a positive whole number.",
            ),
            (
                [Some(3.0), Some(2.0), Some(1.0)],
                "Maximum units per order cannot exceed maximum units per day.",
            ),
            (
                [None, Some(2.0), Some(1.0)],
                "Maximum units per day cannot exceed maximum units per customer account.",
            ),
            (
                [Some(2.0), None, Some(1.0)],
                "Maximum units per order cannot exceed maximum units per customer account.",
            ),
        ] {
            assert_eq!(misfit(&limits, 3).as_deref(), Some(why));
        }
    }

    #[test]
    fn limits_a_listing_has_change_nothing() {
        let (one, none) = (kept(&[Some(1.0), None, None]), kept(&[None; 3]));
        let asked = Asked::Limit([Some(1.0), None, None]);
        let limited = ("purchase-limits-updated", json!({ "purchaseLimits": one }));
        let capped = |limits: Value| {
            let mut data = json!({ "quantityCap": 2 });
            if !limits.is_null() {
                data["purchaseLimits"] = limits;
            }
            ("quantity-cap-updated", data)
        };
        let made = || Ok(Some((LIMITED, json!({ "purchaseLimits": one }))));
        for (events, told) in [
            (vec![], made()),
            (vec![limited.clone()], Ok(None)),
            (vec![limited.clone(), capped(Value::Null)], Ok(None)),
            (vec![limited, capped(none)], made()),
        ] {
            assert_eq!(decided(&asked, &history(&[], &events), &[]), told);
        }
        let mut elsewhere = listing::folded(&history(&[], &[]), ID).unwrap().unwrap();
        elsewhere.native = false;
        assert_eq!(asked.decide(&[], &elsewhere, &[]), rejected());
        let priced = read(Step::Price, costs("9")).unwrap();
        let why = price::CHANNEL_ONLY;
        assert_eq!(priced.decide(&[], &elsewhere, &[]), because(why));
        let gone = history(&[], &[("withdrawn", json!({}))]);
        assert_eq!(decided(&asked, &gone, &[]), rejected());
    }

    #[test]
    fn a_price_is_kept_to_the_cent_or_refused() {
        let decided = |amount: &str, events: &[(&str, Value)]| {
            let asked = read(Step::Price, costs(amount)).unwrap();
            decided(&asked, &history(&[], events), &[])
        };
        let (kind, data) = decided(" 013.5 ", &[]).unwrap().unwrap();
        assert_eq!(kind, price::UPDATED);
        assert_eq!(data["priceAmount"], "13.50");
        assert_eq!(data["priceCurrencyCode"], "USD");
        for amount in ["", "ten", "-1", "1.005", "10000000000"] {
            let why = "Listing price must use dollars and cents within the supported money range.";
            assert_eq!(decided(amount, &[]), because(why), "{amount}");
        }
        for amount in ["0", "0.00"] {
            let why = "Listing price must be greater than zero.";
            assert_eq!(decided(amount, &[]), because(why), "{amount}");
        }
        assert_eq!(
            decided("9", &[("withdrawn", json!({}))]),
            because("Withdrawn listings cannot be updated.")
        );
        // The fee is more than that.
        assert_eq!(decided("0.01", &[]), Err(Refused::Fee.into()));
    }

    #[test]
    fn only_a_graded_card_that_was_never_on_sale_takes_a_number() {
        let card = |number: Value| {
            let card = json!({ "gradingCompany": "PSA", "certificationNumber": number });
            ("gradedCard", card)
        };
        let format = Digits {
            minimum_digits: 8,
            maximum_digits: 8,
        };
        let set = |number: &str, changed: &[(&str, Value)], events: &[(&str, Value)]| {
            let asked = Asked::Certify(number.into());
            decided(&asked, &history(changed, events), &[format])
        };
        let made = |number: &str| Ok(Some((CERTIFIED, json!({ "certificationNumber": number }))));
        let slab = [card(Value::Null)];
        assert_eq!(set(" 1234 5678\u{feff}", &slab, &[]), made("12345678"));
        // One that has a number takes another, and the same one again.
        let known = [card("12345678".into())];
        assert_eq!(set("12345678", &known, &[]), made("12345678"));
        let misfit = Err(Stop::Refused(Refused::Certificate));
        for number in ["", " ", "1234567", "123456789", "1234567a"] {
            assert_eq!(set(number, &slab, &[]), misfit, "{number}");
        }
        assert_eq!(set("12345678", &[], &[]), rejected());
        for event in ["published", "channel-activated", "withdrawn"] {
            let told = set("", &slab, &[(event, json!({}))]);
            assert_eq!(told, rejected(), "{event}");
        }
        for (number, is_one) in [
            ("a".repeat(64), true),
            ("a".repeat(65), false),
            ("\u{1f409}".repeat(64), true),
            ("\u{1f409}".repeat(65), false),
            ("a\u{7}".into(), false),
        ] {
            assert_eq!(numbered(&number, &[]).is_ok(), is_one, "{number}");
        }
    }

    #[test]
    fn a_listing_is_paused_and_taken_back_once() {
        let paused = |reason: Value| ("paused", json!({ "reason": reason }));
        let by_seller = Ok(Some((PAUSED, json!({ "reason": "seller" }))));
        let told = |events: &[(&str, Value)]| decided(&Asked::Pause, &history(&[], events), &[]);
        let why = "Only active listings can be paused.";
        assert_eq!(told(&[]), because(why));
        assert_eq!(told(&[("published", json!({}))]), by_seller);
        assert_eq!(told(&[paused("inventory-capacity".into())]), by_seller);
        for reason in [json!("seller"), Value::Null] {
            assert_eq!(told(&[paused(reason)]), Ok(None));
        }
        let kept = json!({ "reason": "quantity-sold", "reasonBeforeSold": "seller" });
        let sold = paused("quantity-sold".into());
        assert_eq!(told(&[sold]), Ok(Some((PAUSED, kept.clone()))));
        assert_eq!(told(&[("paused", kept)]), Ok(None));

        let withdrawn = ("withdrawn", json!({}));
        let told = |events: &[(&str, Value)]| decided(&Asked::Withdraw, &history(&[], events), &[]);
        assert_eq!(told(&[]), Ok(Some((WITHDRAWN, json!({})))));
        assert_eq!(told(&[withdrawn]), rejected());
    }

    /// `marketplaceListingCanonicalRequest`: a name is of one change alone, however the change is written.
    #[test]
    fn a_change_is_asked_for_in_one_form() {
        let key = Key::given(KEY).unwrap();
        let hash = |step, body| {
            let attempt = read(step, body).unwrap().attempt(ACCOUNT, &key, ID);
            attempt.unwrap().metadata()["marketplaceAttempt"]["requestHash"].clone()
        };
        let price = hash(Step::Price, costs("12.5"));
        assert_eq!(hash(Step::Price, costs(" 012.50 ")), price);
        assert_ne!(hash(Step::Price, costs("12.51")), price);
        let limits = hash(Step::Limit, json!({ "maxUnitsPerDay": "2" }));
        let same = json!({ "purchaseLimits": { "max_units_per_day": 2 } });
        assert_eq!(hash(Step::Limit, same), limits);
        assert_ne!(
            hash(Step::Pause, json!({})),
            hash(Step::Withdraw, json!({}))
        );
    }
}
