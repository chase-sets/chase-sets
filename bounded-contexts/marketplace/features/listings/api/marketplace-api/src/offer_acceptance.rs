//! A seller accepts an offer for one of their listings, and what they would be paid for it. `route.ts`,
//! `runtime.ts`, `managed-authority.ts` and `domain.ts` of the offers, and `evidence-snapshot.ts` of the listings.
//!
//! An acceptance is decided from the events of the offer, of the listing and of the availability of both
//! accounts, and is stored in one append with what each of them was when it was read. The order it becomes takes
//! its place and its units in Ordering first, and gives them back where another writer was first.

use crate::{
    attempts::{Attempt, Done, OFFER_ACCEPT, is_id},
    batches::sha256,
    changes::{Maker, Stop, UNREADABLE, event, fields, limited, odd, text},
    collation::compared,
    evidence::{self, Unjudged},
    listing::{self, unread},
    listing_changes::{LOADING, STILL_LOADING, number},
    listing_state,
    offer::{self, LONG, MOST_EVENTS, Standing, is_evidence, is_text, standing},
    offer_changes::{self, admit, earlier, hash, history, incomplete, refused},
    offer_policies::{self, Policy},
    offers::{self, MISSING},
    outside::Outside,
    photos, policy_changes,
    previews::{self, Terms},
    recovery::{self, Unproven},
    streams::{self, History},
};
use chase_sets_api_mounts::{
    Answer, Body, Failed, Hosted, Limit, Limiter, Query, coerce, money,
    rows::{self, Bind},
};
use chase_sets_commercial_terms_listing_terms::{self as terms, Unquoted};
use chase_sets_event_store::{Append, Expected, Pool, Stored, create_id, now};
use chase_sets_marketplace_inventory_supply_runner::listing::{Listing, REFRESHED, STREAM, Status};
use chase_sets_marketplace_managed_offer_work_runner::offer::{ACCEPTED, Offer, SUBMITTED};
use chase_sets_marketplace_offer_policy_runner::schema::datetime;
use chase_sets_marketplace_seller_availability_sweeps_runner as availability;
use chase_sets_ordering_offer_order_admission::{self as places, Admission, left::Short};
use chase_sets_projection_runner::{Fact, js};
use http::StatusCode;
use serde_json::{Value, json};
use std::{slice, sync::Arc};

/// The surfaces whose limits an account and an address have for the offers they accept.
pub const BY_ACCOUNT: &str = "marketplace.offer.accept.account";
pub const BY_ADDRESS: &str = "marketplace.offer.accept.ip";
/// `rateLimitEnvKey` of each.
pub const ACCOUNT_KEY: &str = "MARKETPLACE_OFFER_ACCEPT_ACCOUNT";
pub const ADDRESS_KEY: &str = "MARKETPLACE_OFFER_ACCEPT_IP";

/// The settings that change those limits.
pub const SETTINGS: [&str; 6] = [
    "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_ACCOUNT_MAX",
    "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_ACCOUNT_WINDOW_MS",
    "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_ACCOUNT_DISABLED",
    "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_IP_MAX",
    "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_IP_WINDOW_MS",
    "CHASE_SETS_RATE_LIMIT_MARKETPLACE_OFFER_ACCEPT_IP_DISABLED",
];

const HOUR: i64 = 60 * 60 * 1000;

const RECORDED: &str = "marketplace.listing.offer-commitment-recorded";
const CHECKED: &str = "marketplace.seller-listing-availability.commitment-checked";
pub const BELOW_FEE: &str =
    "The sales fee is more than this offer, so accepting it would cost you money.";
const BATCH: &str = "That batch isn't valid. Give it a name of up to 512 characters, with no spaces around it, and a size from 1 to 100.";
const TAKEN_WHEN: &str = "A photo on this listing has a capture time we can't read. Correct or clear it, then accept the offer.";
/// Of a seller whose standing is not enough.
const UNTRUSTED: &str = "seller-trust-requirement-unmet";

/// `MARKETPLACE_ACCEPTANCE_BATCH_OFFER_LIMIT`
const MOST_IN_BATCH: usize = 100;

const ACCOUNT: &str = "SELECT status FROM marketplace_account_pages WHERE account_id = $1";

/// How many offers an account accepts a day from wherever it is, and how many come from an address in an hour.
/// Every context of a host that accepts offers counts them together.
pub struct Paced {
    by_account: Arc<Limiter>,
    by_address: Arc<Limiter>,
}

impl Paced {
    pub fn new(hosted: &Hosted) -> Self {
        let limiter = |surface, key, window_ms, max| {
            let limit = Limit {
                max,
                window_ms,
                disabled: false,
            };
            let limit = limit.configured(key, |name| hosted.setting(name));
            hosted.limits.limiter(surface, limit)
        };
        Self {
            by_account: limiter(BY_ACCOUNT, ACCOUNT_KEY, 24 * HOUR, 100),
            by_address: limiter(BY_ADDRESS, ADDRESS_KEY, HOUR, 60),
        }
    }

    /// Counts one more, and refuses it where that is one too many.
    pub fn refuse(&self, account: &str, address: &str) -> Option<Answer> {
        let account = format!("account:{account}");
        if let Some(seconds) = self.by_account.limited_as_made(&account) {
            return Some(limited(BY_ACCOUNT, seconds));
        }
        let seconds = self.by_address.limited_as_made(address)?;
        Some(limited(BY_ADDRESS, seconds))
    }
}

/// Where an acceptance is decided from.
#[derive(Clone, Copy)]
pub struct Market<'a> {
    pub db: &'a Pool,
    /// What products are worth.
    pub prices: &'a Pool,
    pub terms: &'a Terms,
    /// Ordering's, where an order takes its place.
    pub orders: &'a Pool,
    pub outside: &'a Outside,
}

/// `GET /account/offers/matches/{id}/terms-preview`
pub async fn preview(
    db: &Pool,
    terms: &Terms,
    seller: &str,
    id: &str,
    query: &Query,
) -> Result<Answer, Failed> {
    let listing = query.get("listingId").unwrap_or_default();
    let quote = async {
        let id = named(id, "off_", "offerId")?;
        let listing = named(listing, "lst_", "listingId")?;
        quoted(db, terms, seller, id, listing).await
    };
    match quote.await {
        Ok(quote) => Ok(Answer::ok(quote)),
        Err(why) => refused(why.into()),
    }
}

/// Why an acceptance has no price.
pub enum Unpriced {
    Stopped(Stop),
    /// It is for sale, and the terms of its seller do not say what it costs.
    Unquoted(Unquoted),
}

impl From<Unpriced> for Stop {
    fn from(why: Unpriced) -> Self {
        match why {
            Unpriced::Stopped(stop) => stop,
            Unpriced::Unquoted(Unquoted::Fee) => Self::Refused(BELOW_FEE),
            Unpriced::Unquoted(Unquoted::Stopped(stop)) => previews::unresolved(stop).into(),
        }
    }
}

impl From<Stop> for Unpriced {
    fn from(stop: Stop) -> Self {
        Self::Stopped(stop)
    }
}

impl From<Failed> for Unpriced {
    fn from(failed: Failed) -> Self {
        Self::Stopped(failed.into())
    }
}

/// `quoteOfferAcceptanceTerms`
pub async fn quoted(
    db: &Pool,
    terms: &Terms,
    seller: &str,
    id: &str,
    listing: &str,
) -> Result<Value, Unpriced> {
    known(id, listing)?;
    let found = offers::match_for(db, seller, id, listing, true).await?;
    let found = found.ok_or(Stop::Refused(MISSING))?;
    let (facts, current) = open(db, id).await?;
    let managed = current.filter(|current| current.offer.policy.is_some());
    let Some(current) = managed else {
        return priced(terms, seller, crate::text(&found, "price_amount")?).await;
    };
    let quote = priced(terms, seller, &current.offer.price).await?;
    let listed = history(db, &format!("{STREAM}{listing}")).await?.len();
    Ok(held(quote, id, facts.len(), listing, listed))
}

/// `quoteMarketplaceTerms`
pub async fn priced(terms: &Terms, seller: &str, price: &str) -> Result<Value, Unpriced> {
    let at = now();
    match terms::resolve(&terms.db, Some(&terms.accounts), seller, price, &at).await {
        Ok(resolved) => Ok(previews::quote(&resolved, &at)),
        Err(why) => Err(Unpriced::Unquoted(why)),
    }
}

/// The quote for an offer that follows a policy, which holds for the offer and the listing as they are.
fn held(mut quote: Value, id: &str, version: usize, listing: &str, listed: usize) -> Value {
    let print = quote["fee_quote_fingerprint"].as_str().unwrap_or_default();
    let print = format!("{print}|{id}:{version}|{listing}:{listed}");
    quote["fee_quote_fingerprint"] = print.into();
    quote
}

/// `parseTypedIdBoundary`
fn named<'a>(id: &'a str, prefix: &str, field: &str) -> Result<&'a str, Stop> {
    let id = js::trim(id);
    if id.starts_with(prefix) {
        return Ok(id);
    }
    let words = format!("{field} must start with {prefix}.");
    Err(Stop::told(
        StatusCode::BAD_REQUEST,
        "validation_failed",
        &words,
    ))
}

/// `assertOfferRequestIds`
fn known(id: &str, listing: &str) -> Result<(), Stop> {
    offer_changes::known(id)?;
    let words = "That listing ID isn't valid. Check it and try again.";
    is_id(listing).then_some(()).ok_or(Stop::Refused(words))
}

/// What a seller asks for.
#[derive(Debug, Default, PartialEq)]
pub struct Asked {
    pub id: String,
    pub listing: String,
    /// Of the fee the seller was shown.
    pub fingerprint: Option<String>,
    pub name: String,
    pub hash: Option<String>,
    pub batch: Option<String>,
    pub size: Option<f64>,
    /// The offers of the batch, each with its listing.
    pub offers: Vec<(String, String)>,
}

impl Asked {
    fn read(id: &str, body: &Value) -> Result<Self, Stop> {
        let given = |name: &str| match body.get(name) {
            Some(_) => text(body, name).map(Some),
            None => Ok(None),
        };
        let sent = |name: &str| body.get(name).filter(|sent| !sent.is_null());
        let id = named(id, "off_", "offerId")?.to_owned();
        let listing = text(body, "listingId")?;
        let listing = named(&listing, "lst_", "listingId")?.to_owned();
        let fingerprint = given("feeQuoteFingerprint")?;
        let name = text(body, "sourceActionKey")?;
        let hash = hash(body)?;
        let batch = sent("acceptanceBatchId").map(coerce::string);
        let batch = batch.map(|batch| batch.ok_or(Stop::Refused(UNREADABLE)));
        let size = sent("acceptanceBatchSize").map(coerce::number);
        let size = size.map(|size| size.ok_or(Stop::Refused(UNREADABLE)));
        Ok(Self {
            id,
            listing,
            fingerprint,
            name,
            hash,
            batch: batch.transpose()?,
            size: size.transpose()?,
            offers: batched(body.get("acceptanceBatchOffers"))?,
        })
    }

    /// `marketplaceOfferCanonicalRequest`
    fn request(&self) -> Value {
        let [batch, size] = self.batch();
        json!({
            "offerId": self.id,
            "listingId": self.listing,
            "feeQuoteFingerprint": self.fingerprint,
            "acceptanceBatchId": batch,
            "acceptanceBatchSize": size,
        })
    }

    fn attempt(&self, seller: &str) -> Result<Attempt, Stop> {
        let (name, hash) = (&self.name, self.hash.as_deref());
        Attempt::matching(&OFFER_ACCEPT, seller, &self.id, name, hash, &self.request())
    }

    fn batch(&self) -> [Value; 2] {
        [json!(self.batch), number(self.size)]
    }

    /// `assertAcceptanceBatch`
    fn check(&self) -> Result<(), Stop> {
        let is_name = |name: &str| {
            (1..=512).contains(&js::length(name))
                && js::trim(name) == name
                && !name.contains(char::is_control)
        };
        let is_size = |size: f64| size.fract() == 0.0 && (1.0..=100.0).contains(&size);
        let is_batch = self.batch.as_deref().is_none_or(is_name) && self.size.is_none_or(is_size);
        is_batch.then_some(()).ok_or(Stop::Refused(BATCH))
    }

    /// How many offers its batch has.
    fn sized(&self) -> Option<f64> {
        self.batch.as_ref().map(|_| self.size.unwrap_or(1.0))
    }

    /// The other offers of its batch, as many as it says it has.
    fn others(&self) -> Vec<&(String, String)> {
        let most = self.sized().map_or(0, |size| size as usize - 1);
        let others = self.offers.iter().filter(|(id, _)| *id != self.id);
        others.take(most).collect()
    }
}

/// `parseAcceptanceBatchOffers`
fn batched(offers: Option<&Value>) -> Result<Vec<(String, String)>, Stop> {
    let offers = offers.and_then(Value::as_array).into_iter().flatten();
    let read = offers.take(MOST_IN_BATCH).enumerate().map(|(at, offer)| {
        let id = |name: &str, prefix: &str| {
            let field = format!("acceptanceBatchOffers[{at}].{name}");
            let id = offer.get(name).and_then(Value::as_str);
            named(id.unwrap_or_default(), prefix, &field).map(str::to_owned)
        };
        Ok((id("offerId", "off_")?, id("listingId", "lst_")?))
    });
    read.collect()
}

/// `POST /account/offers/matches/{id}/accept`
pub async fn accept(
    market: Market<'_>,
    maker: &Maker,
    id: &str,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let made = async { accepted(market, maker, Asked::read(id, &body)?).await };
    match made.await {
        Ok(done) => Ok(Answer::new(StatusCode::CREATED, answered(&done))),
        Err(stop) => refused(stop),
    }
}

/// What an acceptance stored last, by the body it was asked with.
pub async fn stored_of(
    db: &Pool,
    seller: &str,
    id: &str,
    body: &Value,
) -> Result<Stored, Unproven> {
    let attempt = Asked::read(id, body).and_then(|asked| asked.attempt(seller));
    let attempt = attempt.map_err(|_| Unproven::Unread)?;
    recovery::stored(db, &attempt).await
}

/// `acceptOffer`
pub async fn accepted(market: Market<'_>, maker: &Maker, asked: Asked) -> Result<Done, Stop> {
    let (db, seller) = (market.db, maker.account());
    known(&asked.id, &asked.listing)?;
    let attempt = asked.attempt(seller)?;
    if let Some(first) = earlier(db, maker, &attempt).await? {
        return Ok(first);
    }
    let (facts, current) = open(db, &asked.id).await?;
    let status = current.as_ref().map(|current| current.status);
    if status == Some("accepted") {
        let told = last(&facts, ACCEPTED);
        let by = json!({
            "acceptedSellerAccountId": told["sellerAccountId"],
            "acceptedListingId": told["listingId"],
        });
        return first(&facts, &asked, seller).ok_or_else(|| taken(by));
    }
    asked.check()?;
    let current = current.ok_or_else(|| not_open("draft"))?;
    if current.status != "submitted" {
        return Err(not_open(current.status));
    }
    let offer = &current.offer;
    let page = rows::all(db, ACCOUNT, &[Bind::Text(&offer.buyer)]).await?;
    let status = page.first().and_then(|row| row.get("status"));
    if status.and_then(Value::as_str) != Some("active") {
        return Err(not_open(current.status));
    }
    if offer.buyer == seller {
        return Err(Stop::Refused("Accounts cannot accept their own offers."));
    }
    let buying = Presence::read(db, &offer.buyer).await?;
    if !buying.takes_offers {
        return Err(not_open(current.status));
    }
    let policy = managed(market, &current).await?;
    let found = offers::match_for(db, seller, &asked.id, &asked.listing, false).await?;
    let listing_stream = format!("{STREAM}{}", asked.listing);
    let listed = history(db, &listing_stream).await?;
    let selling = Presence::read(db, seller).await?;
    let found = found.ok_or_else(|| not_eligible(&asked.listing))?;
    if !selling.is_selling {
        return Err(Stop::Refused("Seller listing availability is off."));
    }
    let listing = eligible(&listed, &asked, seller, offer)?;
    let found = offers::told(found)?;
    match found.get("managed_status").and_then(Value::as_str) {
        None => {}
        Some("refresh_required") => return Err(unmanaged("managed_offer_refresh_required")),
        Some(_) => return Err(unmanaged("managed_offer_held")),
    }
    if listing.item.is_empty() || found.get("can_fulfill") != Some(&Value::Bool(true)) {
        return Err(Stop::Refused(
            "Seller does not have enough active supply to accept this offer.",
        ));
    }
    match market.outside.sells(seller, &listing.item).await {
        Ok(false) => {}
        Ok(true) => return Err(not_eligible(&asked.listing)),
        Err(failed) => {
            tracing::error!("whether an item is listed elsewhere: {}", failed.0);
            return Err(unavailable());
        }
    }

    let at = now();
    let listed = History::of(listed);
    let judged = evidence::judged(db, &listing, &listed, &at).await;
    let (requirements, readiness) = judged.map_err(|why| match why {
        Unjudged::Loading => loading(&asked.listing),
        Unjudged::Failed(failed) => failed.into(),
    })?;
    if readiness["ready"] != true {
        return Err(lacking(&asked.listing, &readiness));
    }
    let photos = photos::folded(&listed.facts)?;
    let evidence = snapshot(&photos, &requirements["policyHash"], &at);
    let shown = evidence["evidence"].as_array().into_iter().flatten();
    let mut taken = shown.filter_map(|photo| photo["capturedAt"].as_str());
    if taken.any(|taken| !taken.is_empty() && !datetime(taken)) {
        return Err(Stop::Refused(TAKEN_WHEN));
    }
    let quote = priced(market.terms, seller, &offer.price).await;
    let mut quote = quote.map_err(Stop::from)?;
    let version = listed.facts.len();
    if policy.is_some() {
        quote = held(quote, &asked.id, facts.len(), &asked.listing, version);
    }
    if quote["fee_quote_fingerprint"].as_str() != asked.fingerprint.as_deref() {
        return Err(stale(quote));
    }
    let made = last(&facts, SUBMITTED);
    let sale = Sale {
        asked: &asked,
        seller,
        offer,
        made,
        item: &listing.item,
        version: version as i64 + 1,
        requirements: &requirements,
        evidence: &evidence,
        quote: &quote,
        at: &at,
    };
    let accepting = [event(ACCEPTED, sale.accepted()?)];
    let next = facts.len() as i64 + 1;
    let done = done(&asked.id, &asked.listing, &listing.item, &evidence, next);
    // What could not be read again is not stored, and takes no place.
    let kept = bound(seller, "", &asked.batch(), &done);
    if done.whole.as_ref().and_then(stored).is_none() || !is_bound(&kept) {
        return Err(Failed("an acceptance has what is not stored of one".into()).into());
    }

    let mut wanted = vec![place_of(&asked, &current, made, &asked.id, &asked.listing)];
    wanted.extend(beside(db, &asked).await?);
    let place = create_id("ooa");
    match places::admit(market.orders, &place, seller, &wanted).await {
        Ok(Admission::Admitted) => {}
        Ok(refused) => {
            // Another send of this may have been accepted, and have taken the last place.
            let (facts, _) = open(db, &asked.id).await?;
            return first(&facts, &asked, seller).ok_or_else(|| no_place(&refused));
        }
        Err(_) => {
            // It may be there although the answer was lost.
            give_back(market.orders, &place).await;
            return Err(unavailable());
        }
    }

    let recorded = json!({
        "offerId": asked.id,
        "quantity": offer.quantity,
        "evidenceSnapshotHash": evidence["snapshotHash"],
        "committedAt": at,
    });
    let committing = [
        event(REFRESHED, json!({ "evidenceRequirements": requirements })),
        event(RECORDED, recorded),
    ];
    let checked = json!({ "offerId": asked.id, "listingId": asked.listing, "checkedAt": at });
    let checked = [event(CHECKED, checked)];
    let offer_stream = offer::stream(&asked.id);
    let append = |stream, version, events| Append {
        stream,
        expected: Expected::Version(version),
        context: &maker.context,
        events,
    };
    let guard = policy.iter();
    let guard = guard.map(|(stream, version)| append(stream.as_str(), *version, &[]));
    let mut change: Vec<Append<'_>> = guard.collect();
    change.push(append(&offer_stream, facts.len() as i64, &accepting));
    change.push(append(&listing_stream, version as i64, &committing));
    let mut present = [
        append(&selling.stream, selling.version, &checked),
        append(&buying.stream, buying.version, &[]),
    ];
    present.sort_by(|left, right| left.stream.cmp(right.stream));
    change.extend(present);
    match attempt.commit(db, maker, &change, done).await {
        // Nothing was stored. After any other failure it may have been, and then the place is used or runs out.
        Err(Stop::Overtaken) => {
            give_back(market.orders, &place).await;
            overtaken(db, &asked, seller, &buying.stream, policy.is_some()).await
        }
        made => made,
    }
}

/// What an acceptance comes to that another change was before.
async fn overtaken(
    db: &Pool,
    asked: &Asked,
    seller: &str,
    buying: &str,
    is_managed: bool,
) -> Result<Done, Stop> {
    let (facts, latest) = open(db, &asked.id).await?;
    if let Some(first) = first(&facts, asked, seller) {
        return Ok(first);
    }
    let status = latest.map_or("draft", |latest| latest.status);
    let is_open = match status {
        "accepted" => true,
        "submitted" => Presence::of(db, buying.to_owned()).await?.takes_offers,
        _ => false,
    };
    if !is_open {
        return Err(not_open(status));
    }
    Err(match (is_managed, status) {
        (true, _) => unmanaged("managed_offer_conflict"),
        (_, "accepted") => taken(json!({ "listingId": asked.listing })),
        _ => not_eligible(&asked.listing),
    })
}

/// `assertConfirmedFeeQuote`
fn stale(quote: Value) -> Stop {
    let words = "Fee quote is stale. Refresh the fee preview before continuing.";
    let mut answer = Answer::error(StatusCode::CONFLICT, "fee_quote_stale", words);
    answer.body["error"]["currentQuote"] = quote;
    Stop::Told(Box::new(answer))
}

/// What an order of an offer takes.
fn place_of(
    asked: &Asked,
    standing: &Standing,
    made: &Value,
    id: &str,
    listing: &str,
) -> places::Offer {
    let sale = asked.batch.as_deref();
    places::Offer {
        id: id.to_owned(),
        source: sale.unwrap_or(id).to_owned(),
        is_batch: sale.is_some(),
        buyer: standing.offer.buyer.clone(),
        listing: listing.to_owned(),
        quantity: standing.offer.quantity,
        destination: made["shippingDestinationSnapshot"].clone(),
    }
}

/// What the other offers of the batch would take. They only say how much is asked for: each is decided when it
/// is accepted itself.
async fn beside(db: &Pool, asked: &Asked) -> Result<Vec<places::Offer>, Stop> {
    let others = asked.others();
    if others.is_empty() {
        return Ok(Vec::new());
    }
    let mut streams: Vec<String> = others.iter().map(|(id, _)| offer::stream(id)).collect();
    streams.sort();
    streams.dedup();
    let streams: Vec<&str> = streams.iter().map(String::as_str).collect();
    let found = streams::several(db, &streams, MOST_EVENTS).await;
    let found = found.map_err(|_| incomplete())?;
    let mut places = Vec::new();
    for (id, listing) in others {
        let Some(facts) = found.get(&offer::stream(id)) else {
            continue;
        };
        let facts = facts.as_ref().ok_or_else(incomplete)?;
        let current = standing(facts).ok_or_else(incomplete)?;
        if let Some(current) = current.filter(|current| current.status == "submitted") {
            let made = last(facts, SUBMITTED);
            places.push(place_of(asked, &current, made, id, listing));
        }
    }
    Ok(places)
}

/// Why an order has no place.
fn no_place(refused: &Admission) -> Stop {
    match refused {
        Admission::Short(Short {
            listing,
            needed,
            left,
        }) => {
            let words = format!(
                "This listing has {left} left to sell, counting sales still in progress, and you're accepting \
                 {needed}. Raise the listing's quantity, then try again."
            );
            let details = json!({ "listingId": listing, "needed": needed, "left": left });
            unready("listing_quantity_reached", &words, details)
        }
        Admission::Full {
            limit,
            open,
            needed,
            fits,
        } => {
            let words = match *needed > 1 {
                true => format!(
                    "This sale needs {needed} open orders. Your limit ({limit}) leaves room for {fits}, counting \
                     sales still in progress. Ship orders or raise your limit, then try again."
                ),
                false => format!(
                    "This would take you past your open order limit ({limit}), counting sales still in progress. \
                     Ship an order or raise your limit, then try again."
                ),
            };
            let details =
                json!({ "limit": limit, "openOrders": open, "needed": needed, "fits": fits });
            unready("seller_order_capacity_reached", &words, details)
        }
        Admission::Admitted => odd(),
    }
}

/// A place that is not given back runs out by itself.
async fn give_back(orders: &Pool, place: &str) {
    let _ = places::cancel(orders, place).await;
}

fn answered(done: &Done) -> Value {
    let result = done.whole.as_ref().unwrap_or(&Value::Null);
    json!({
        "id": done.id,
        "listingId": result["listingId"],
        "inventoryItemId": result["inventoryItemId"],
        "evidenceSnapshotHash": result["listingEvidenceSnapshot"]["snapshotHash"],
        "version": done.version,
        "status": "accepted",
    })
}

/// `MarketplaceOfferAcceptanceReadinessError`
fn unready(code: &str, words: &str, details: Value) -> Stop {
    let error = json!({ "code": code, "message": words, "details": details });
    let status = match code {
        "offer_order_admission_unavailable" => StatusCode::SERVICE_UNAVAILABLE,
        _ => StatusCode::CONFLICT,
    };
    Stop::Told(Box::new(Answer::new(status, json!({ "error": error }))))
}

/// Nothing was accepted, and the same may be sent again.
fn unavailable() -> Stop {
    let words = "We can't accept offers right now. Try again in a few minutes.";
    unready("offer_order_admission_unavailable", words, json!({}))
}

fn not_open(status: &str) -> Stop {
    let words = "Offer is not open for acceptance.";
    unready("offer_not_open", words, json!({ "status": status }))
}

fn not_eligible(listing: &str) -> Stop {
    let words = "The selected Listing is no longer eligible for this Offer.";
    unready(
        "listing_not_eligible",
        words,
        json!({ "listingId": listing }),
    )
}

fn taken(details: Value) -> Stop {
    let words = "Offer has already been accepted.";
    unready("offer_already_accepted", words, details)
}

/// `ManagedOfferConflictError`
fn unmanaged(code: &str) -> Stop {
    let words = match code {
        "managed_offer_held" => "Managed Offer is not currently available for acceptance.",
        _ => {
            "Offer authority or price changed. Refresh and confirm the current Offer before retrying."
        }
    };
    Stop::told(StatusCode::CONFLICT, code, words)
}

/// `offerAcceptanceResultSchema`: what is kept of an acceptance, where it is one.
pub fn stored(result: &Value) -> Option<Value> {
    let names = ["offerId", "listingId", "inventoryItemId"];
    let is_whole = result.as_object().is_some_and(|told| told.len() == 5)
        && names.iter().all(|name| is_text(result.get(*name), LONG))
        && result["version"]
            .as_i64()
            .is_some_and(|version| version >= 0)
        && is_evidence(&result["listingEvidenceSnapshot"]);
    is_whole.then(|| result.clone())
}

/// What an attempt keeps of the acceptance beside its result: `append` of `attempt.ts`.
pub fn bound(seller: &str, request: &str, [batch, size]: &[Value; 2], done: &Done) -> Value {
    let result = done.whole.as_ref().unwrap_or(&Value::Null);
    json!({
        "schemaVersion": 1,
        "sellerAccountId": seller,
        "offerId": done.id,
        "listingId": result["listingId"],
        "batchId": batch,
        "batchSize": size,
        "requestHash": request,
        "ownerStatus": "committed",
        "offerVersion": done.version,
        "inventoryItemId": result["inventoryItemId"],
        "evidenceSnapshotHash": result["listingEvidenceSnapshot"]["snapshotHash"],
    })
}

/// `acceptanceBindingSchema`, of what is not told by a result that was read.
pub fn is_bound(bound: &Value) -> bool {
    let names = ["sellerAccountId", "offerId", "listingId", "inventoryItemId"];
    let size = &bound["batchSize"];
    names.iter().all(|name| is_text(bound.get(*name), 128))
        && (bound["batchId"].is_null() || is_text(bound.get("batchId"), 512))
        && (size.is_null() || size.as_i64().is_some_and(|size| (1..=100).contains(&size)))
        && bound["offerVersion"]
            .as_i64()
            .is_some_and(|version| version > 0)
}

fn done(id: &str, listing: &str, item: &str, evidence: &Value, version: i64) -> Done {
    let whole = json!({
        "offerId": id,
        "listingId": listing,
        "inventoryItemId": item,
        "listingEvidenceSnapshot": evidence,
        "version": version,
    });
    Done {
        id: id.to_owned(),
        whole: Some(whole),
        version,
        ..Done::default()
    }
}

/// The events of an offer, and how it stands.
async fn open(db: &Pool, id: &str) -> Result<(Vec<Fact>, Option<Standing>), Stop> {
    let facts = history(db, &offer::stream(id)).await?;
    let current = standing(&facts).ok_or_else(incomplete)?;
    Ok((facts, current))
}

fn last<'a>(facts: &'a [Fact], kind: &str) -> &'a Value {
    let last = facts.iter().rfind(|fact| fact.kind == kind);
    last.map_or(&Value::Null, |fact| &fact.payload)
}

/// The acceptance of an offer, where this seller made it for this listing: `acceptedResult`.
fn first(facts: &[Fact], asked: &Asked, seller: &str) -> Option<Done> {
    let told = last(facts, ACCEPTED);
    let is_theirs = told["sellerAccountId"] == *seller && told["listingId"] == *asked.listing;
    let item = told["inventoryItemId"].as_str().filter(|_| is_theirs)?;
    let (id, listing) = (&asked.id, &asked.listing);
    let evidence = &told["listingEvidenceSnapshot"];
    Some(done(id, listing, item, evidence, facts.len() as i64))
}

/// Whether an account sells and takes offers, by the events of it.
struct Presence {
    stream: String,
    is_selling: bool,
    takes_offers: bool,
    version: i64,
}

impl Presence {
    async fn read(db: &Pool, account: &str) -> Result<Self, Stop> {
        Self::of(db, availability::stream(account)).await
    }

    async fn of(db: &Pool, stream: String) -> Result<Self, Stop> {
        let facts = history(db, &stream).await?;
        let state = availability::State::of(&facts).map_err(|_| incomplete())?;
        Ok(Self {
            is_selling: state.listings.is_none(),
            takes_offers: state.offers.is_none(),
            version: facts.len() as i64,
            stream,
        })
    }
}

/// `acceptance` of the managed offers: the stream and the version of the policy an offer follows, where it still
/// asks for the price the offer has.
async fn managed(market: Market<'_>, current: &Standing) -> Result<Option<(String, i64)>, Stop> {
    let offer = &current.offer;
    let Some(id) = &offer.policy else {
        return Ok(None);
    };
    let stream = offer_policies::stream(id);
    let policy = Policy::read(&history(market.db, &stream).await?).ok_or_else(incomplete)?;
    let admitted = admit(&policy, current, &offer.price, offer.currency.as_deref());
    admitted.map_err(|stop| match stop {
        Stop::Refused(_) => unmanaged("managed_offer_held"),
        stop => stop,
    })?;
    match policy_changes::target(market.prices, &policy, current).await? {
        None => Err(unmanaged("managed_offer_held")),
        Some(price) if price != offer.price => Err(unmanaged("managed_offer_refresh_required")),
        Some(_) => Ok(Some((stream, policy.version))),
    }
}

/// The listing, where it is on sale and is of the product the offer asks for.
fn eligible(facts: &[Fact], asked: &Asked, seller: &str, offer: &Offer) -> Result<Listing, Stop> {
    let id = &asked.listing;
    let state = listing_state::folded(facts, id)?.unwrap_or_default();
    let listing = listing::folded(facts, id)?.ok_or_else(|| not_eligible(id))?;
    let has_price = listing.price().map_err(unread)?.is_some();
    let is_eligible = listing.account == seller
        && listing.native
        && listing.status == Status::Active
        && has_price
        && offer.currency.is_some()
        && state["priceCurrencyCode"].as_str() == offer.currency.as_deref()
        && listing.product.as_ref() == Some(&offer.product)
        && listing.catalog_item.as_ref() == Some(&offer.catalog_item);
    is_eligible
        .then_some(listing)
        .ok_or_else(|| not_eligible(id))
}

/// What a listing or its seller lacks of what the policy asks for.
fn lacking(listing: &str, readiness: &Value) -> Stop {
    let actions = readiness["nextActions"].as_array().into_iter().flatten();
    let unmet: Vec<&Value> = actions.map(|action| &action["code"]).collect();
    let (code, words) = match unmet.iter().any(|code| **code == UNTRUSTED) {
        true => (
            "listing_seller_trust_incomplete",
            "Seller trust requirements are incomplete for this Listing.",
        ),
        false => (
            "listing_evidence_incomplete",
            "Listing Evidence requirements are incomplete.",
        ),
    };
    let details = json!({ "listingId": listing, "unmetCodes": unmet });
    unready(code, words, details)
}

/// A listing that nobody can judge yet, because Catalog's facts of its item have not all arrived.
fn loading(listing: &str) -> Stop {
    unready(LOADING, STILL_LOADING, json!({ "listingId": listing }))
}

/// `buildListingEvidenceSnapshot`: the photos a listing shows, as they are when it is sold.
fn snapshot(photos: &[Value], policy: &Value, at: &str) -> Value {
    let shown = photos.iter().filter(|photo| photo["status"] == "active");
    let mut shown: Vec<&Value> = shown.collect();
    let place = |photo: &Value| photo["sortOrder"].as_f64().unwrap_or_default();
    let name = |photo: &Value| photo["photoId"].as_str().unwrap_or_default().to_owned();
    shown.sort_by(|left, right| {
        let by_place = place(left).total_cmp(&place(right));
        by_place.then_with(|| compared(&name(left), &name(right)))
    });
    let evidence: Vec<Value> = shown.into_iter().map(shown_as).collect();
    let mut snapshot = json!({ "schemaVersion": 1, "policyHash": policy, "evidence": evidence });
    let hash = format!("sha256:{}", sha256(&js::identity(&snapshot)));
    json!({
        "schemaVersion": 1,
        "policyHash": policy,
        "snapshotHash": hash,
        "createdAt": at,
        "evidence": snapshot["evidence"].take(),
    })
}

fn shown_as(photo: &Value) -> Value {
    const PICTURE: [&str; 8] = [
        "role",
        "storageKey",
        "publicUrl",
        "width",
        "height",
        "density",
        "mediaType",
        "byteSize",
    ];
    let set = &photo["assetSet"];
    let made = set["variants"].as_array().into_iter().flatten();
    let assets = slice::from_ref(&set["source"]).iter().chain(made);
    // What a picture lacks is left out, and what lacks something is not stored.
    let assets = assets.map(|picture| {
        let members = PICTURE.iter();
        let members =
            members.filter_map(|name| Some(((*name).to_owned(), picture.get(*name)?.clone())));
        Value::Object(members.collect())
    });
    json!({
        "photoId": photo["photoId"],
        "slotId": photo["slotId"],
        "viewKind": photo["viewKind"],
        "sortOrder": photo["sortOrder"],
        "sourceHash": set["sourceHash"],
        "assetRevision": photo["assetRevision"],
        "capturedAt": photo["capturedAt"],
        "uploadedAt": photo["uploadedAt"],
        "assets": assets.collect::<Vec<_>>(),
    })
}

/// `AcceptOffer` of the domain: what is sold to whom, at which terms.
struct Sale<'a> {
    asked: &'a Asked,
    seller: &'a str,
    offer: &'a Offer,
    /// What the buyer said when they made the offer.
    made: &'a Value,
    item: &'a str,
    /// Of the listing, with what the policy asks of it now.
    version: i64,
    requirements: &'a Value,
    evidence: &'a Value,
    quote: &'a Value,
    at: &'a str,
}

impl Sale<'_> {
    fn accepted(&self) -> Result<Value, Stop> {
        let Self {
            asked,
            offer,
            made,
            requirements,
            quote,
            ..
        } = self;
        let amount = |name: &str| {
            let cents = quote[name].as_str().and_then(money::cents);
            cents.map(money::amount).ok_or_else(odd)
        };
        let cap = match &quote["marketplace_sales_fee_cap_amount"] {
            Value::Null => None,
            _ => Some(amount("marketplace_sales_fee_cap_amount")?),
        };
        Ok(json!({
            "offerId": offer.id,
            "buyerAccountId": offer.buyer,
            "sellerAccountId": self.seller,
            "listingId": asked.listing,
            "inventoryItemId": js::trim(self.item),
            "listingVersion": self.version,
            "catalogItemId": offer.catalog_item,
            "productId": offer.product,
            "itemTitle": made["itemTitle"],
            "itemSubtitle": made["itemSubtitle"],
            "selectedOptions": made["selectedOptions"],
            "productSummary": made["productSummary"],
            "shippingDestinationSnapshot": made["shippingDestinationSnapshot"],
            "priceAmount": offer.price,
            "priceCurrencyCode": offer.currency,
            "quantityRequested": offer.quantity,
            "acceptedAt": self.at,
            "marketplaceSalesFeePercentageBps": quote["marketplace_sales_fee_percentage_bps"],
            "marketplaceSalesFeeFixedAmount": amount("marketplace_sales_fee_fixed_amount")?,
            "marketplaceSalesFeeCapAmount": cap,
            "marketplaceSalesFeeUnitAmount": amount("marketplace_sales_fee_unit_amount")?,
            "sellerNetUnitAmount": amount("seller_net_unit_amount")?,
            "shippingAllowancePercentageBps": quote["shipping_allowance_percentage_bps"],
            "termsScheduleId": trimmed(quote["schedule_id"].as_str()),
            "termsAgreementId": trimmed(quote["agreement_id"].as_str()),
            "termsResolvedAt": quote["resolved_at"],
            "feeQuoteFingerprint": quote["fee_quote_fingerprint"],
            "listingEvidencePolicyId": trimmed(requirements["policyId"].as_str()),
            "listingEvidencePolicyVersion": requirements["policyVersion"],
            "listingEvidencePolicyHash": requirements["policyHash"],
            "listingEvidenceSnapshot": self.evidence,
            "acceptanceBatchId": trimmed(asked.batch.as_deref()),
            "acceptanceBatchSize": number(asked.sized()),
        }))
    }
}

/// `normalizeOptionalText`
fn trimmed(text: Option<&str>) -> Option<&str> {
    text.map(js::trim).filter(|text| !text.is_empty())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::offer::tests::fact;

    fn body() -> Value {
        json!({
            "listingId": " lst_1 ",
            "feeQuoteFingerprint": "10.00|1.00|9.00|500||",
            "sourceActionKey": "a_name_of_22_characters",
        })
    }

    fn asked(change: impl Fn(&mut Value)) -> Result<Asked, Stop> {
        let mut body = body();
        change(&mut body);
        Asked::read(" off_1 ", &body)
    }

    fn told(stop: Stop) -> (u16, Value) {
        let answer = refused(stop).unwrap();
        (answer.status.as_u16(), answer.body["error"].clone())
    }

    #[test]
    fn what_a_seller_sends_is_hashed_as_it_was_read() {
        let one = asked(|_| {}).unwrap();
        let request = json!({
            "offerId": "off_1",
            "listingId": "lst_1",
            "feeQuoteFingerprint": "10.00|1.00|9.00|500||",
            "acceptanceBatchId": null,
            "acceptanceBatchSize": null,
        });
        assert_eq!(one.request(), request);
        assert_eq!((one.check(), one.sized()), (Ok(()), None));
        let many = asked(|body| {
            body["acceptanceBatchId"] = "batch".into();
            body["acceptanceBatchSize"] = "3".into();
            body["acceptanceBatchOffers"] = json!([
                { "offerId": "off_1", "listingId": "lst_1" },
                { "offerId": " off_2", "listingId": "lst_2" },
                { "offerId": "off_2", "listingId": "lst_2" },
                { "offerId": "off_3", "listingId": "lst_3" },
            ]);
        });
        let many = many.unwrap();
        assert_eq!(many.request()["acceptanceBatchSize"], 3);
        assert_eq!((many.check(), many.sized()), (Ok(()), Some(3.0)));
        // As many beside the offer as the batch says there are.
        let two = ("off_2".to_owned(), "lst_2".to_owned());
        assert_eq!(many.others(), [&two, &two]);
        let unsized_ = asked(|body| {
            body["acceptanceBatchId"] = "batch".into();
            body["acceptanceBatchOffers"] = json!([{ "offerId": "off_2", "listingId": "lst_2" }]);
        });
        let unsized_ = unsized_.unwrap();
        assert_eq!((unsized_.check(), unsized_.sized()), (Ok(()), Some(1.0)));
        assert!(unsized_.others().is_empty());
        let batch = |name: Value, size: Value| {
            let sent = asked(|body| {
                body["acceptanceBatchId"] = name.clone();
                body["acceptanceBatchSize"] = size.clone();
            });
            sent.unwrap()
        };
        assert_eq!(batch(Value::Null, Value::Null), one);
        // A batch without a name is none, but its size is looked at.
        let unnamed = batch(Value::Null, 2.into());
        assert_eq!((unnamed.check(), unnamed.sized()), (Ok(()), None));
        for name in ["a".repeat(512), "\u{1f409}".repeat(256), "a b".into()] {
            assert_eq!(batch(name.into(), 100.into()).check(), Ok(()));
        }
        let no = Err(Stop::Refused(BATCH));
        for name in ["", " batch", "batch\u{feff}", "a\tb", "a\u{85}b"].map(str::to_owned) {
            assert_eq!(
                batch(name.as_str().into(), 1.into()).check(),
                no,
                "{name:?}"
            );
        }
        for name in ["a".repeat(513), "\u{1f409}".repeat(257)] {
            assert_eq!(batch(name.into(), 1.into()).check(), no);
        }
        for size in [
            json!(1.5),
            json!("many"),
            json!(-1),
            json!(0),
            json!(101),
            json!(false),
        ] {
            assert_eq!(batch("batch".into(), size.clone()).check(), no, "{size}");
            assert_eq!(batch(Value::Null, size).check(), no);
        }
    }

    #[test]
    fn an_id_of_another_kind_is_refused_by_the_name_it_was_sent_under() {
        let words = |asked: Result<Asked, Stop>| told(asked.unwrap_err()).1["message"].clone();
        let listing = asked(|body| body["listingId"] = "off_1".into());
        assert_eq!(words(listing), "listingId must start with lst_.");
        let offer = Asked::read("lst_1", &body());
        assert_eq!(words(offer), "offerId must start with off_.");
        for (offer, name) in [
            (
                json!({ "offerId": 7, "listingId": "lst_1" }),
                "offerId must start with off_.",
            ),
            (
                json!({ "offerId": "off_2" }),
                "listingId must start with lst_.",
            ),
            (json!(null), "offerId must start with off_."),
        ] {
            let sent = asked(|body| {
                let first = json!({ "offerId": "off_1", "listingId": "lst_1" });
                body["acceptanceBatchOffers"] = json!([first, offer]);
            });
            assert_eq!(words(sent), format!("acceptanceBatchOffers[1].{name}"));
        }
        // What is no list is none, and of a long one the first hundred are read.
        let none = asked(|body| body["acceptanceBatchOffers"] = "off_2".into());
        assert!(none.unwrap().offers.is_empty());
        let long = asked(|body| {
            let mut offers = vec![json!({ "offerId": "off_2", "listingId": "lst_2" }); 100];
            offers.push(Value::Null);
            body["acceptanceBatchOffers"] = offers.into();
        });
        assert_eq!(long.unwrap().offers.len(), 100);
        assert!(known("off_1", "lst_1").is_ok());
        let words = "That listing ID isn't valid. Check it and try again.";
        assert_eq!(known("off_1", "lst_ 1"), Err(Stop::Refused(words)));
    }

    fn photo(id: &str, place: i64, status: &str) -> Value {
        let picture = |role: &str, density: Value| {
            json!({
                "role": role, "storageKey": format!("k/{role}"),
                "publicUrl": format!("https://photos.test/{role}"), "width": 10, "height": 20,
                "density": density, "mediaType": "image/webp", "byteSize": 30, "more": 1,
            })
        };
        json!({
            "photoId": id, "slotId": null, "viewKind": "front", "sortOrder": place, "status": status,
            "capturedAt": null, "uploadedAt": "2026-12-01T00:00:00.000Z", "assetRevision": "rev-1",
            "replacesPhotoId": null,
            "assetSet": {
                "sourceHash": "abc",
                "source": picture("source", Value::Null),
                "variants": [picture("card", 2.into())],
            },
        })
    }

    /// The hashes are those `buildListingEvidenceSnapshot` makes of the same photos.
    #[test]
    fn a_listing_is_kept_as_it_was_sold() {
        let photos = [
            photo("b", 1, "active"),
            photo("a", 2, "active"),
            photo("B", 1, "active"),
            photo("gone", 0, "removed"),
        ];
        let at = "2026-12-02T00:00:00.000Z";
        let kept = snapshot(&photos, &"hash".into(), at);
        let shown = kept["evidence"].as_array().unwrap().iter();
        let shown: Vec<&Value> = shown.map(|photo| &photo["photoId"]).collect();
        assert_eq!(shown, ["b", "B", "a"]);
        assert_eq!(
            kept["snapshotHash"],
            "sha256:bf96720efc7d0a3f92f5e9bf5fddb82a618aa89c57988de53f0eb6d069a005d9"
        );
        assert!(is_evidence(&kept));
        assert_eq!(
            snapshot(&[], &Value::Null, at)["snapshotHash"],
            "sha256:4eb9c5f4bda917f7ef2eb72228eae6bbf0ae618c3c66c7feeb5db73f5e5d344a"
        );
        // A picture that lacks something is no evidence.
        let mut damaged = photo("a", 1, "active");
        let source = damaged["assetSet"]["source"].as_object_mut().unwrap();
        source.shift_remove("density");
        assert!(!is_evidence(&snapshot(&[damaged], &"hash".into(), at)));
    }

    fn sold(asked: &Asked, quote: &Value) -> Result<Value, Stop> {
        let offer = Offer {
            id: "off_1".into(),
            buyer: "acc_1".into(),
            catalog_item: "cat_1".into(),
            product: "prd_1".into(),
            quantity: 2,
            price: "10.00".into(),
            currency: Some("USD".into()),
            ..Offer::default()
        };
        let made = json!({
            "itemTitle": "Ray", "itemSubtitle": null, "selectedOptions": [], "productSummary": null,
            "shippingDestinationSnapshot": {
                "name": "A", "line1": "1 Road", "city": "B", "state": "CA", "postalCode": "9", "country": "US",
            },
        });
        let sale = Sale {
            asked,
            seller: "acc_2",
            offer: &offer,
            made: &made,
            item: "inv_1",
            version: 4,
            requirements: &json!({ "policyId": " ", "policyVersion": 0, "policyHash": "hash" }),
            evidence: &snapshot(
                &[photo("a", 1, "active")],
                &"hash".into(),
                "2026-12-02T00:00:00.000Z",
            ),
            quote,
            at: "2026-12-02T00:00:00.000Z",
        };
        sale.accepted()
    }

    fn quote() -> Value {
        json!({
            "marketplace_sales_fee_percentage_bps": 1000,
            "marketplace_sales_fee_fixed_amount": "0.3",
            "marketplace_sales_fee_cap_amount": "0",
            "marketplace_sales_fee_unit_amount": "1.30",
            "seller_net_unit_amount": "8.70",
            "shipping_allowance_percentage_bps": 500,
            "schedule_id": "sch_1",
            "agreement_id": null,
            "resolved_at": "2026-12-02T00:00:00.000Z",
            "fee_quote_fingerprint": "10.00|1.30|8.70|500|sch_1|",
        })
    }

    #[test]
    fn an_acceptance_says_what_was_sold_and_at_which_terms() {
        let asked = asked(|body| body["acceptanceBatchId"] = "batch".into()).unwrap();
        let accepted = sold(&asked, &quote()).unwrap();
        for (name, value) in [
            ("listingVersion", json!(4)),
            ("priceAmount", json!("10.00")),
            ("quantityRequested", json!(2)),
            ("marketplaceSalesFeeFixedAmount", json!("0.30")),
            ("marketplaceSalesFeeCapAmount", json!("0.00")),
            ("termsScheduleId", json!("sch_1")),
            ("termsAgreementId", Value::Null),
            ("listingEvidencePolicyId", Value::Null),
            ("acceptanceBatchId", json!("batch")),
            ("acceptanceBatchSize", json!(1)),
        ] {
            assert_eq!(accepted[name], value, "{name}");
        }
        let mut uncapped = quote();
        uncapped["marketplace_sales_fee_cap_amount"] = Value::Null;
        let uncapped = sold(&asked, &uncapped).unwrap();
        assert_eq!(uncapped["marketplaceSalesFeeCapAmount"], Value::Null);
        // It is read again as one, and the same request is told the same of it.
        let mut submission = accepted.clone();
        submission["offerId"] = "off_1".into();
        let facts = [
            fact(SUBMITTED, 1, submission),
            fact(ACCEPTED, 2, accepted.clone()),
        ];
        let current = standing(&facts).unwrap().unwrap();
        assert_eq!(current.status, "accepted");
        let again = first(&facts, &asked, "acc_2").unwrap();
        let evidence = &accepted["listingEvidenceSnapshot"];
        assert_eq!(again, done("off_1", "lst_1", "inv_1", evidence, 2));
        assert_eq!(first(&facts, &asked, "acc_3"), None);
        assert_eq!(first(&facts[..1], &asked, "acc_2"), None);
        let answer = answered(&again);
        assert_eq!(answer["evidenceSnapshotHash"], evidence["snapshotHash"]);
        assert_eq!(
            (&answer["version"], &answer["status"]),
            (&json!(2), &json!("accepted"))
        );
    }

    #[test]
    fn an_acceptance_is_stored_with_what_can_be_read_again() {
        let evidence = snapshot(&[], &"hash".into(), "2026-12-02T00:00:00.000Z");
        let done = done("off_1", "lst_1", "inv_1", &evidence, 2);
        assert_eq!(stored(done.whole.as_ref().unwrap()), done.whole);
        let mut more = done.whole.clone().unwrap();
        more["more"] = 1.into();
        assert_eq!(stored(&more), None);
        let is_kept =
            |batch: Value, size: Value| is_bound(&bound("acc_2", "request", &[batch, size], &done));
        assert!(is_kept(Value::Null, Value::Null));
        assert!(is_kept("batch".into(), 100.into()));
        assert!(!is_kept("".into(), 1.into()));
        assert!(!is_kept("x".repeat(513).into(), 1.into()));
        assert!(!is_kept("batch".into(), 101.into()));
        assert!(!is_kept("batch".into(), 1.5.into()));
    }

    #[test]
    fn a_quote_of_a_followed_offer_holds_for_both_versions() {
        let held = held(quote(), "off_1", 3, "lst_1", 7);
        let print = "10.00|1.30|8.70|500|sch_1||off_1:3|lst_1:7";
        assert_eq!(held["fee_quote_fingerprint"], print);
        let (status, error) = told(stale(held.clone()));
        assert_eq!((status, &error["code"]), (409, &json!("fee_quote_stale")));
        assert_eq!(error["currentQuote"], held);
    }

    #[test]
    fn a_listing_lacks_trust_before_it_lacks_photos() {
        let lacks = |codes: &[&str]| {
            let codes: Vec<Value> = codes.iter().map(|code| json!({ "code": code })).collect();
            told(lacking("lst_1", &json!({ "nextActions": codes }))).1
        };
        let photos = lacks(&["photo-count-unmet"]);
        assert_eq!(photos["code"], "listing_evidence_incomplete");
        let trust = lacks(&["photo-count-unmet", UNTRUSTED]);
        assert_eq!(trust["code"], "listing_seller_trust_incomplete");
        let details =
            json!({ "listingId": "lst_1", "unmetCodes": ["photo-count-unmet", UNTRUSTED] });
        assert_eq!(trust["details"], details);
    }

    #[test]
    fn a_listing_nobody_can_judge_yet_is_told_as_such() {
        let (status, error) = told(loading("lst_1"));
        assert_eq!((status, &error["code"]), (409, &json!(LOADING)));
        assert_eq!(error["details"], json!({ "listingId": "lst_1" }));
    }

    /// What a seller without a place for the order is told, with the numbers left out.
    pub fn placeless() -> [String; 3] {
        let full = |needed| Admission::Full {
            limit: 71,
            open: 70,
            needed,
            fits: 73,
        };
        let short = Admission::Short(Short {
            listing: "lst_1".into(),
            needed: 72,
            left: 74,
        });
        [short, full(1), full(72)].map(|refused| {
            let (status, error) = told(no_place(&refused));
            assert_eq!(status, 409);
            let words = error["message"].as_str().unwrap();
            [
                ("71", "limit"),
                ("72", "needed"),
                ("73", "fits"),
                ("74", "left"),
            ]
            .iter()
            .fold(words.to_owned(), |words, (number, name)| {
                words.replace(number, &format!("{{{name}}}"))
            })
        })
    }

    #[test]
    fn an_order_without_a_place_is_told_what_there_is_room_for() {
        let refused = Admission::Full {
            limit: 3,
            open: 2,
            needed: 2,
            fits: 1,
        };
        let (_, error) = told(no_place(&refused));
        assert_eq!(error["code"], "seller_order_capacity_reached");
        let details = json!({ "limit": 3, "openOrders": 2, "needed": 2, "fits": 1 });
        assert_eq!(error["details"], details);
        assert_eq!(placeless().len(), 3);
        let unavailable = unready("offer_order_admission_unavailable", "", json!({}));
        assert_eq!(told(unavailable).0, 503);
    }
}
