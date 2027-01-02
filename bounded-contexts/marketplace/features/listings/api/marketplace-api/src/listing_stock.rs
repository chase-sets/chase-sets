//! How many units of its item a listing offers, and a listing that goes on sale. Both are decided beside the
//! item's other listings and stored together with what the item's own stream says of them: two routes of
//! `route.ts` and the commands of `runtime.ts` behind them.

use crate::{
    NAME,
    attempts::is_id,
    changes::{Maker, fields, text_of},
    commands::{self, Name},
    evidence, is_object,
    listing::{self, unread},
    listing_changes::{
        Event, Limits, Refused, Stop, changed, closing, fit, in_force, kept, limits, number, priced,
    },
    outside::{self, Outside},
    previews::{self, Terms},
    streams::{self, AT_ONCE, History},
    supply, text,
};
use chase_sets_api_mounts::{
    Answer, Body, Commits, Failed, coerce, money,
    rows::{self, Bind},
};
use chase_sets_commercial_terms_listing_terms::{self as terms, Unquoted};
use chase_sets_event_store::{
    Append, AppendIdentified, Expected, Identified, NewEvent, Pool, Stored, append, create_id, now,
};
use chase_sets_marketplace_inventory_supply_runner::listing::{
    self as stock, CAPACITY, COMMITTED, Listing, PAUSED, PUBLISHED, REFRESHED, REGISTERED, STREAM,
    Status,
};
use chase_sets_marketplace_listing_command_runner::{
    attempt::{Attempt, PUBLISH, QUANTITY},
    create::{CAP, OVER},
    engine::{UNMEASURED, UNPRICED},
    follows,
    outside::ELSEWHERE,
    price::{self, CAPPED},
};
use chase_sets_projection_runner::Fact;
use http::{HeaderMap, StatusCode};
use serde_json::{Value, json};

/// `decidedAgainOnConflict`
const PASSES: usize = 5;
/// How often a change is decided anew because the item's listings changed.
const TRIES: usize = 5;

/// Why a listing does not go on sale.
const NO_ITEM: &str = "Listing inventory item is missing.";
const GONE: &str = "Withdrawn listings cannot be published.";
const GONE_BEFORE: &str = "Withdrawn listings cannot refresh evidence requirements.";
const ON_SALE: &str = "Listing is already active.";
const JUDGED_BEFORE: &str =
    "Listing evidence requirements changed. Refresh readiness before publication.";

const AVAILABILITY: &str = "marketplace.seller-listing-availability-";

/// `readListingIdsCreatedForItems`, of one item: the listings made before the item had a stream of its own.
const CREATED: &str = "SELECT substr(stream_id, 21) AS listing_id FROM event_store_events \
    WHERE event_type = 'marketplace.listing.created' AND starts_with(stream_id, 'marketplace.listing-') \
    AND payload->'inventoryItemId' = to_jsonb($1::text)";

/// What a route does.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Step {
    Quantity,
    Publish,
}

/// What its caller asks for.
#[derive(Debug, PartialEq)]
enum Asked {
    Quantity(Quantity),
    Publish,
}

#[derive(Debug, PartialEq)]
struct Quantity {
    /// None for all there is in stock, now and later.
    cap: Option<f64>,
    limits: Option<Limits>,
    /// Of the fee the seller was shown.
    fingerprint: Option<String>,
}

/// What is to become of a listing.
enum Command<'a> {
    /// `UpdateListingQuantityCap`
    Quantity {
        cap: f64,
        follows: bool,
        limits: Option<Limits>,
        /// How many units are new, and what is kept of the terms of each.
        added: Option<(f64, Value)>,
    },
    /// `PublishListing`, of one that meets these requirements.
    Publish {
        requirements: &'a Value,
        at: &'a str,
    },
}

/// Where a listing's terms are looked up, and whether its item may sell elsewhere.
#[derive(Clone, Copy)]
pub struct Sources<'a> {
    pub terms: &'a Terms,
    pub outside: &'a Outside,
}

/// One of the changes, of the listing `id` of the session's account.
pub async fn change(
    db: &Pool,
    of: Sources<'_>,
    maker: &Maker,
    step: Step,
    id: &str,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    changed(made(db, of, maker, step, id, headers, &body).await)
}

/// The same for a body that was read. The events of the change are recorded for its answer.
pub async fn made(
    db: &Pool,
    of: Sources<'_>,
    maker: &Maker,
    step: Step,
    id: &str,
    headers: &HeaderMap,
    body: &Value,
) -> Result<Answer, Stop> {
    let stream = &format!("{STREAM}{id}");
    let change = Change {
        db,
        of,
        maker,
        id,
        stream,
    };
    change.made(step, headers, body).await
}

struct Change<'a> {
    db: &'a Pool,
    of: Sources<'a>,
    maker: &'a Maker,
    id: &'a str,
    stream: &'a str,
}

impl Change<'_> {
    async fn made(&self, step: Step, headers: &HeaderMap, body: &Value) -> Result<Answer, Stop> {
        let (account, id) = (self.maker.account(), self.id);
        let asked = Asked::read(step, id, body)?;
        let name = Name::read(headers, body)?;
        let (mutation, mut passes) = match step {
            Step::Quantity => (&QUANTITY, PASSES),
            Step::Publish => (&PUBLISH, 1),
        };
        let attempt = Attempt::listing(mutation, account, &name.key, id, &asked.request(id));
        let attempt = attempt.ok_or_else(|| Failed("a listing no attempt can name".into()))?;
        name.is_of(&attempt)?;
        loop {
            passes -= 1;
            let begun = commands::begun(self.db, account, &name.key, id, &attempt, self.stream);
            let (history, earlier) = begun.await?;
            if let Some(last) = earlier {
                return Ok(self.repeated(&asked, last));
            }
            let done = match &asked {
                Asked::Quantity(asked) => self.offer(&attempt, &history.facts, asked).await,
                Asked::Publish => self.publish(&attempt, &history).await,
            };
            let stop = match done {
                Ok(version) => return Ok(self.told(&asked, version)),
                Err(stop) => stop,
            };
            // Another send of it may have been first, or this one after all.
            if let Some(last) = commands::stored_after_all(self.db, self.stream, &attempt).await {
                return Ok(self.repeated(&asked, last));
            }
            if passes == 0 || !stop.is_passing() {
                return Err(stop);
            }
        }
    }

    fn told(&self, asked: &Asked, version: i64) -> Answer {
        let status = asked.status();
        Answer::ok(json!({ "id": self.id, "version": version, "status": status }))
    }

    fn repeated(&self, asked: &Asked, last: Stored) -> Answer {
        let answer = self.told(asked, last.version);
        // It is named before what this send stored by itself, as in `withMarketplaceAttemptReceipt`.
        let attempts = Commits::default();
        attempts.record(NAME, &[last]);
        self.maker.commits.put_first(&attempts);
        answer
    }

    fn owned(&self, facts: &[Fact]) -> Result<Listing, Stop> {
        let listing = listing::folded(facts, self.id)?;
        let listing = listing.filter(|listing| listing.account == self.maker.account());
        listing.ok_or_else(|| Refused::Missing.into())
    }

    /// `updateListingQuantityCap`. Answers with the version the listing has then.
    async fn offer(
        &self,
        attempt: &Attempt,
        facts: &[Fact],
        asked: &Quantity,
    ) -> Result<i64, Stop> {
        let listing = self.owned(facts)?;
        let price = listing.amount().map_err(unread)?;
        let is_whole = listing.native && !listing.item.is_empty();
        let price = price.filter(|price| is_whole && !price.is_empty());
        let price = price.ok_or(Refused::Rejected)?;
        let (item, account) = (&listing.item, self.maker.account());
        let left = supply::left(self.db, item, Some(account)).await?;
        let left = left.unwrap_or(0);
        let is_sold = listing.sold_out();
        // Every unit of a quantity that is sold out is gone, so all of the new one is added.
        let offered = if is_sold { 0 } else { listing.cap };
        let cap = match asked.cap {
            Some(cap) => cap,
            None => {
                let shelf = Shelf::load(self.db, item, self.id).await?;
                shelf.beside(left).max(offered).max(1) as f64
            }
        };
        let units = cap - offered as f64;
        let mut added = None;
        if units > 0.0 {
            let lock = self.quoted(price, asked.fingerprint.as_deref()).await?;
            // The units a paused listing gets have to be there now. Those of a draft are counted when it
            // goes on sale.
            if listing.status == Status::Paused && cap > left as f64 {
                return Err(Refused::Full.into());
            }
            added = Some((units, lock));
        }
        let command = Command::Quantity {
            cap,
            follows: asked.cap.is_none(),
            limits: asked.limits,
            added,
        };
        let version = facts.len() as i64;
        // It goes on sale again by itself, unless its seller had paused it. Publishing asks then.
        if is_sold && listing.reason_before_sold() != Some(stock::SELLER) {
            self.only_here(item).await?;
        }
        if listing.offered() || is_sold {
            return self.commit(attempt, &command, Some(version)).await;
        }
        let events = command.decide(facts, &listing)?;
        if events.is_empty() {
            return Ok(version);
        }
        let events = commands::identified(attempt, events);
        self.store(&[self.append(self.stream, version, &events)])
            .await?;
        Ok(version + events.len() as i64)
    }

    /// What is kept of the terms a unit is sold at now, which its seller has to have been shown.
    async fn quoted(&self, price: &str, shown: Option<&str>) -> Result<Value, Stop> {
        let quote = quoted(self.of.terms, self.maker.account(), price).await?;
        if quote["fee_quote_fingerprint"].as_str() == shown {
            return Ok(lock(&quote).ok_or(Refused::Rejected)?);
        }
        let words = "Fee quote is stale. Refresh the fee preview before continuing.";
        let mut answer = Answer::error(StatusCode::CONFLICT, "fee_quote_stale", words);
        answer.body["error"]["currentQuote"] = quote;
        Err(Stop::Told(answer))
    }

    /// `publishListing`. The listing keeps what the policy asks of it whether or not it goes on sale.
    async fn publish(&self, attempt: &Attempt, history: &History) -> Result<i64, Stop> {
        let facts = &history.facts;
        let listing = self.owned(facts)?;
        unsold(&listing)?;
        if listing.item.is_empty() {
            return Err(Refused::Rejected.because(NO_ITEM));
        }
        self.only_here(&listing.item).await?;
        certified(&listing)?;
        let price = listing.amount().map_err(unread)?;
        let has_price = price.is_some_and(|price| !price.is_empty());
        for (is_there, why) in [
            (has_price, price::UNPRICED),
            (listing.measured(), UNMEASURED),
        ] {
            if !is_there {
                return Err(Refused::Rejected.because(why));
            }
        }
        let at = now();
        let (requirements, readiness) = evidence::judged(self.db, &listing, history, &at).await?;
        // It may have changed while that was looked up.
        let facts = streams::whole(self.db, self.stream, None).await?.facts;
        if self.owned(&facts)?.status == Status::Withdrawn {
            return Err(Refused::Rejected.because(GONE_BEFORE));
        }
        let mut session = self.db.session().await.map_err(Failed::from)?;
        let (kind, payload) = refreshed(&requirements);
        let event = NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        };
        let refresh = Append {
            stream: self.stream,
            expected: Expected::Version(facts.len() as i64),
            context: &self.maker.context,
            events: &[event],
        };
        let stored = append(&mut session, refresh).await?;
        drop(session);
        self.maker.commits.record(NAME, &stored);
        if readiness["ready"] != true {
            let words =
                "This listing isn't ready to publish yet. Open it to see what it still needs.";
            let code = "listing_evidence_incomplete";
            let mut answer = Answer::error(StatusCode::CONFLICT, code, words);
            answer.body["error"]["currentEvidenceReadiness"] = readiness;
            return Err(Stop::Told(answer));
        }
        let command = Command::Publish {
            requirements: &requirements,
            at: &at,
        };
        self.commit(attempt, &command, None).await
    }

    /// Refuses an item that may sell in a listing elsewhere, and one nobody can say it of.
    async fn only_here(&self, item: &str) -> Result<(), Stop> {
        match self.of.outside.sells(self.maker.account(), item).await {
            Ok(false) => Ok(()),
            Ok(true) => Err(Refused::Elsewhere.because(ELSEWHERE)),
            Err(failed) => {
                tracing::error!("whether an item is listed elsewhere: {}", failed.0);
                Err(Refused::Unknown.because(outside::UNKNOWN))
            }
        }
    }

    /// `commitCapacityBoundListingCommand`, for a listing that is still at the version `expected`.
    async fn commit(
        &self,
        attempt: &Attempt,
        command: &Command<'_>,
        expected: Option<i64>,
    ) -> Result<i64, Stop> {
        let mut tries = TRIES;
        loop {
            tries -= 1;
            let facts = streams::whole(self.db, self.stream, None).await?.facts;
            let listing = self.owned(&facts)?;
            let version = facts.len() as i64;
            if expected.is_some_and(|expected| expected != version) {
                return Err(Stop::Overtaken);
            }
            if listing.item.is_empty() {
                return Err(Refused::Rejected.because(NO_ITEM));
            }
            let shelf = Shelf::load(self.db, &listing.item, self.id).await?;
            let left = supply::left(self.db, &listing.item, None).await?;
            let left = left.ok_or(Refused::NoItem)?;
            let mut events = command.decide(&facts, &listing)?;
            if events.is_empty() {
                return Ok(version);
            }
            let mut told = after(&facts, &events);
            let mut next = self.owned(&told)?;
            if listing.sold_out() {
                // It offers units again, and nothing else kept it off sale.
                if next.paused_for(CAPACITY) {
                    let caps = shelf.with(next.cap);
                    if caps.iter().sum::<i64>() > left {
                        return Err(Refused::Full.into());
                    }
                    if next.native {
                        events.extend(self.recovered(&next, &told).await?);
                        told = after(&facts, &events);
                        next = self.owned(&told)?;
                    }
                } else if next.offered() && shelf.with(next.cap).iter().sum::<i64>() > left {
                    // It goes on waiting for photos, and its seller's channels offer the units.
                    return Err(Refused::Full.into());
                }
            } else if !shelf.takes(&listing, &next, &facts, left) {
                return Err(Refused::Full.into());
            }
            let count = events.len() as i64;
            let beside = shelf.told(self.id, next.cap).into_iter();
            let beside: Vec<_> = beside.map(anonymous).collect();
            let events = commands::identified(attempt, events);
            let appends = [
                self.append(&shelf.stream, shelf.version, &beside),
                self.append(self.stream, version, &events),
            ];
            match self.store(&appends).await {
                Ok(()) => return Ok(version + count),
                Err(stop) if tries > 0 && stop.is_passing() => {}
                Err(stop) => return Err(stop),
            }
        }
    }

    /// `inventoryCapacityRecoveryEvents`: a listing that has units again goes on sale, or says what it still
    /// waits for.
    async fn recovered(&self, listing: &Listing, facts: &[Fact]) -> Result<Vec<Event>, Stop> {
        let waits = |block: &str| {
            let waits = listing.blocked(block);
            Ok(waits.map(|data| (PAUSED, data)).into_iter().collect())
        };
        if listing.price().map_err(unread)?.is_none() {
            return waits("price-incomplete");
        }
        if !listing.measured() {
            return waits("shipping-measure-missing");
        }
        let seller = format!("{AVAILABILITY}{}", listing.account);
        let seller = streams::whole(self.db, &seller, None).await?;
        if stock::away(&seller.facts).map_err(unread)? {
            return waits("seller-away");
        }
        let (at, history) = (now(), History::of(facts.to_vec()));
        match evidence::judged(self.db, listing, &history, &at).await {
            Ok((_, readiness)) if readiness["ready"] != true => waits("evidence-incomplete"),
            Ok((requirements, _)) if listing.certified() => {
                Ok(vec![refreshed(&requirements), published(listing, &at)])
            }
            _ => waits("publication-unavailable"),
        }
    }

    fn append<'a>(
        &'a self,
        stream: &'a str,
        version: i64,
        events: &'a [Identified],
    ) -> AppendIdentified<'a> {
        AppendIdentified {
            stream,
            expected: Expected::Version(version),
            context: &self.maker.context,
            events,
        }
    }

    async fn store(&self, appends: &[AppendIdentified<'_>]) -> Result<(), Stop> {
        let stored = closing(self.db, self.id, appends).await?;
        self.maker.commits.record(NAME, &stored);
        Ok(())
    }
}

/// `quoteListingTerms`
pub async fn quoted(of: &Terms, account: &str, price: &str) -> Result<Value, Stop> {
    priced(price)?;
    let at = now();
    match terms::resolve(&of.db, Some(&of.accounts), account, price, &at).await {
        Ok(resolved) => Ok(previews::quote(&resolved, &at)),
        Err(Unquoted::Fee) => Err(Refused::Fee.into()),
        Err(Unquoted::Stopped(stop)) => Err(previews::unresolved(stop).into()),
    }
}

/// Whether a listing can offer that many units. The seller's page keeps no more.
pub fn cap(asked: f64) -> Result<i64, Stop> {
    if asked.fract() != 0.0 || asked < 1.0 {
        return Err(Refused::Rejected.because(CAP));
    }
    if asked > f64::from(i32::MAX) {
        return Err(Refused::Rejected.because(OVER));
    }
    Ok(asked as i64)
}

impl Asked {
    fn read(step: Step, id: &str, body: &Value) -> Result<Self, Stop> {
        if !is_id(id) {
            return Err(Refused::Address.into());
        }
        if step == Step::Publish {
            return Ok(Self::Publish);
        }
        // Only a null asks for all there is. A quantity that was left out is none.
        let cap = match body.get("quantityCap") {
            Some(Value::Null) => None,
            None => Some(0.0),
            Some(given) => {
                let number = coerce::number(given);
                Some(number.ok_or_else(|| Failed("a quantity has no number".into()))?)
            }
        };
        let own = body.get("purchaseLimits").filter(|own| is_object(own));
        Ok(Self::Quantity(Quantity {
            cap,
            limits: own.map(|_| limits(body)).transpose()?,
            fingerprint: text_of(body, "feeQuoteFingerprint").map(str::to_owned),
        }))
    }

    /// What it is called once it is done.
    fn status(&self) -> &'static str {
        match self {
            Self::Quantity(_) => "quantity-cap-updated",
            Self::Publish => "published",
        }
    }

    /// `marketplaceListingCanonicalRequest`
    fn request(&self, id: &str) -> Value {
        match self {
            Self::Quantity(Quantity { cap, limits, .. }) => json!({
                "listingId": id,
                "quantityCap": number(*cap),
                "purchaseLimits": limits.as_ref().map(kept),
            }),
            Self::Publish => json!({ "listingId": id }),
        }
    }
}

impl Command<'_> {
    /// The events of it, or none where the listing is so already.
    fn decide(&self, facts: &[Fact], listing: &Listing) -> Result<Vec<Event>, Stop> {
        let is_gone = listing.status == Status::Withdrawn;
        match self {
            Self::Quantity { .. } if is_gone => Err(Refused::Rejected.into()),
            Self::Publish { .. } if is_gone => Err(Refused::Rejected.because(GONE)),
            Self::Quantity {
                cap,
                follows,
                limits,
                added,
            } => offered(facts, listing, *cap, *follows, *limits, added.as_ref()),
            Self::Publish { requirements, at } => {
                if listing.status == Status::Active {
                    return Err(Refused::Rejected.because(ON_SALE));
                }
                sellable(listing)?;
                let has_price = listing.price().map_err(unread)?.is_some();
                let hash = |of: &Value| of["requirementHash"].clone();
                let is_judged = required(facts).map(hash) == Some(hash(requirements));
                for (is_so, why) in [
                    (has_price, UNPRICED),
                    (listing.measured(), UNMEASURED),
                    (is_judged, JUDGED_BEFORE),
                ] {
                    if !is_so {
                        return Err(Refused::Rejected.because(why));
                    }
                }
                Ok(vec![published(listing, at)])
            }
        }
    }
}

/// What a listing of its own needs before anything is asked about it.
fn sellable(listing: &Listing) -> Result<(), Stop> {
    unsold(listing)?;
    certified(listing)
}

fn unsold(listing: &Listing) -> Result<(), Stop> {
    if !listing.native {
        return Err(Refused::Rejected.because(price::CHANNEL_ONLY));
    }
    if listing.sold_out() {
        return Err(Refused::SoldOut.into());
    }
    Ok(())
}

fn certified(listing: &Listing) -> Result<(), Stop> {
    let is_certified = listing.certified();
    is_certified
        .then_some(())
        .ok_or_else(|| Refused::Uncertified.into())
}

/// `UpdateListingQuantityCap`
fn offered(
    facts: &[Fact],
    listing: &Listing,
    asked: f64,
    all: bool,
    limits: Option<Limits>,
    added: Option<&(f64, Value)>,
) -> Result<Vec<Event>, Stop> {
    let cap = cap(asked)?;
    let own = in_force(facts);
    let limits = limits.unwrap_or_else(|| {
        [
            "maxUnitsPerOrder",
            "maxUnitsPerDay",
            "maxUnitsPerCustomerAccount",
        ]
        .map(|name| own[name].as_f64())
    });
    if !fit(&limits, cap) {
        return Err(Refused::Rejected.into());
    }
    let limits = kept(&limits);
    let is_sold = listing.sold_out();
    let locks = match is_sold {
        true => Vec::new(),
        false => locks(facts)?,
    };
    let locks = resized(locks, cap, added)?;
    let last = locks.last().ok_or(Refused::Rejected)?;
    let did = follows(facts);
    if !is_sold && listing.cap == cap && did == all && limits == own {
        return Ok(Vec::new());
    }
    let mut data = json!({ "quantityCap": cap, "purchaseLimits": limits });
    for (name, value) in price::projected(last) {
        data[name] = value;
    }
    if did != all {
        data["followsStock"] = all.into();
    }
    data["feeLocks"] = locks.into();
    let mut events = vec![(CAPPED, data)];
    if is_sold {
        // The pause it goes on with. One for want of stock ends by itself once there is some.
        let paused = facts.iter().rfind(|fact| fact.kind == PAUSED);
        let before = paused.and_then(|fact| fact.payload["reasonBeforeSold"].as_str());
        let reason = before.unwrap_or(CAPACITY);
        events.push((PAUSED, json!({ "reason": reason })));
    }
    Ok(events)
}

/// The terms of the units a listing offers, the newest last.
pub fn locks(facts: &[Fact]) -> Result<Vec<Value>, Stop> {
    let said = [listing::CREATED, price::UPDATED, CAPPED];
    let last = facts
        .iter()
        .rfind(|fact| said.contains(&fact.kind.as_str()));
    let locks = last.and_then(|fact| fact.payload["feeLocks"].as_array());
    Ok(locks.cloned().ok_or_else(rows::unread)?)
}

/// `resizeMarketplaceListingFeeLocks`: units are added at the terms of now, and the newest go first.
fn resized(
    mut locks: Vec<Value>,
    cap: i64,
    added: Option<&(f64, Value)>,
) -> Result<Vec<Value>, Stop> {
    let units = |lock: &Value| {
        let units = lock["unitCount"].as_f64();
        units.map(|units| units as i64).ok_or_else(rows::unread)
    };
    let mut over = -cap;
    for lock in &locks {
        over += units(lock)?;
    }
    match added {
        Some((count, lock)) if over < 0 && *count == -over as f64 => {
            let mut lock = lock.clone();
            lock["unitCount"] = (-over).into();
            locks.push(lock);
        }
        None if over >= 0 => {
            while over > 0 {
                let mut newest = locks.pop().ok_or(Refused::Rejected)?;
                let left = units(&newest)? - over;
                over = (-left).max(0);
                if left > 0 {
                    newest["unitCount"] = left.into();
                    locks.push(newest);
                }
            }
        }
        _ => return Err(Refused::Rejected.into()),
    }
    Ok(locks)
}

/// `feeLockFromMarketplaceTermsQuote`, normalized, without how many units have it. None for terms no unit
/// can have.
pub fn lock(quote: &Value) -> Option<Value> {
    let cents = |name: &str| quote[name].as_str().and_then(money::cents);
    let cap = match &quote["marketplace_sales_fee_cap_amount"] {
        Value::Null => None,
        _ => Some(cents("marketplace_sales_fee_cap_amount").filter(|cap| *cap > 0)?),
    };
    let shipping = &quote["shipping_allowance_percentage_bps"];
    shipping
        .as_i64()
        .filter(|share| (0..=10_000).contains(share))?;
    Some(json!({
        "terms": {
            "marketplaceSalesFeePercentageBps": quote["marketplace_sales_fee_percentage_bps"],
            "marketplaceSalesFeeFixedAmount": money::amount(cents("marketplace_sales_fee_fixed_amount")?),
            "marketplaceSalesFeeCapAmount": cap.map(money::amount),
            "shippingAllowancePercentageBps": shipping,
            "termsScheduleId": quote["schedule_id"],
            "termsAgreementId": quote["agreement_id"],
            "termsResolvedAt": quote["resolved_at"],
        },
        "marketplaceSalesFeeUnitAmount": quote["marketplace_sales_fee_unit_amount"],
        "sellerNetUnitAmount": quote["seller_net_unit_amount"],
        "feeQuoteFingerprint": quote["fee_quote_fingerprint"],
    }))
}

/// What the policy asked of a listing when it was looked at last.
fn required(facts: &[Fact]) -> Option<&Value> {
    let said = [listing::CREATED, REFRESHED];
    let last = facts
        .iter()
        .rfind(|fact| said.contains(&fact.kind.as_str()));
    last.map(|fact| &fact.payload["evidenceRequirements"])
}

fn refreshed(requirements: &Value) -> Event {
    (REFRESHED, json!({ "evidenceRequirements": requirements }))
}

fn published(listing: &Listing, at: &str) -> Event {
    let data = json!({
        "listingId": listing.id,
        "sellerAccountId": listing.account,
        "publishedAt": at,
    });
    (PUBLISHED, data)
}

/// An event that is found by nobody's name for the change.
pub fn anonymous((kind, payload): Event) -> Identified {
    Identified {
        id: create_id("evt"),
        event: NewEvent {
            kind,
            payload,
            metadata: Value::Null,
        },
    }
}

/// A listing's events with those that come next.
fn after(facts: &[Fact], events: &[Event]) -> Vec<Fact> {
    let mut told = facts.to_vec();
    for (kind, payload) in events {
        let Some(last) = told.last().cloned() else {
            break;
        };
        told.push(Fact {
            version: last.version + 1,
            kind: (*kind).into(),
            payload: payload.clone(),
            ..last
        });
    }
    told
}

/// What an item's stream and its other listings say when one of its listings changes.
#[derive(Debug, PartialEq)]
pub struct Shelf {
    item: String,
    pub stream: String,
    pub version: i64,
    /// The listings the stream does not name yet, in order, with the one that changes.
    unnamed: Vec<String>,
    /// How many units each of the others offers that is on sale here, or on its seller's channels while it
    /// waits for photos.
    offered: Vec<i64>,
}

impl Shelf {
    pub async fn load(db: &Pool, item: &str, id: &str) -> Result<Self, Failed> {
        let stream = stock::capacity_stream(item).map_err(unread)?;
        let facts = streams::whole(db, &stream, None).await?.facts;
        let named = stock::registry(&facts, item).map_err(unread)?;
        let mut unnamed = Vec::new();
        if named.is_empty() {
            for row in rows::all(db, CREATED, &[Bind::Text(item)]).await? {
                unnamed.push(text(&row, "listing_id")?.to_owned());
            }
        }
        if !named.iter().any(|named| named == id) {
            unnamed.push(id.to_owned());
        }
        let unnamed = stock::listings(unnamed).map_err(unread)?;
        let others = named.iter().chain(&unnamed).filter(|other| *other != id);
        let others: Vec<_> = others.map(|other| format!("{STREAM}{other}")).collect();
        let mut offered = Vec::new();
        for some in others.chunks(AT_ONCE) {
            let some: Vec<_> = some.iter().map(String::as_str).collect();
            for (stream, facts) in streams::several(db, &some, usize::MAX).await? {
                let facts = facts.ok_or_else(rows::unread)?;
                let other = stream.strip_prefix(STREAM).unwrap_or_default();
                let other = listing::folded(&facts, other)?;
                let other = other.filter(Listing::offered);
                offered.extend(other.map(|other| other.cap));
            }
        }
        Ok(Self {
            item: item.to_owned(),
            stream,
            version: facts.len() as i64,
            unnamed,
            offered,
        })
    }

    /// How many of the `left` units no other listing offers.
    pub fn beside(&self, left: i64) -> i64 {
        left - self.offered.iter().sum::<i64>()
    }

    /// What the item's stream is told of the listings it does not name.
    pub fn named(&self) -> Option<Event> {
        let data = json!({ "inventoryItemId": self.item, "listingIds": self.unnamed });
        (!self.unnamed.is_empty()).then_some((REGISTERED, data))
    }

    /// The units of every offered listing, once one of `cap` is among them.
    fn with(&self, cap: i64) -> Vec<i64> {
        let mut caps = self.offered.clone();
        caps.push(cap);
        caps
    }

    /// `assertActiveListingCapacity`: whether `left` units do for a listing that becomes `next`. Units that
    /// go on sale for the first time must all be there.
    fn takes(&self, listing: &Listing, next: &Listing, facts: &[Fact], left: i64) -> bool {
        let caps = match next.offered() {
            true => self.with(next.cap),
            false => self.offered.clone(),
        };
        let is_first = listing.status == Status::Draft && !follows(facts);
        match next.cap > listing.cap || is_first {
            true => caps.iter().sum::<i64>() <= left,
            false => stock::fit(&caps, left),
        }
    }

    /// What the item's stream is told: the listings it does not name, and how many units this one offers.
    fn told(&self, id: &str, cap: i64) -> Vec<Event> {
        let mut told: Vec<_> = self.named().into_iter().collect();
        let data = json!({ "inventoryItemId": self.item, "listingId": id, "quantityCap": cap });
        told.push((COMMITTED, data));
        told
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        commands::tests::{ACCOUNT, NAME as KEY},
        listing_changes::tests::{ID, history},
    };
    use chase_sets_marketplace_listing_command_runner::Key;

    fn asked(body: Value) -> Result<Asked, Stop> {
        Asked::read(Step::Quantity, ID, &body)
    }

    fn quote(cap: Value) -> Value {
        json!({
            "marketplace_sales_fee_unit_amount": "1.50",
            "seller_net_unit_amount": "8.50",
            "marketplace_sales_fee_percentage_bps": 1000,
            "marketplace_sales_fee_fixed_amount": "0.5",
            "marketplace_sales_fee_cap_amount": cap,
            "shipping_allowance_percentage_bps": 500,
            "schedule_id": "sch_2",
            "agreement_id": null,
            "resolved_at": "2026-12-02T00:00:00.000Z",
            "fee_quote_fingerprint": "new",
        })
    }

    fn units(locks: &Value) -> Vec<i64> {
        let locks = locks.as_array().unwrap().iter();
        locks
            .map(|lock| lock["unitCount"].as_i64().unwrap())
            .collect()
    }

    fn folded(facts: &[Fact]) -> Listing {
        listing::folded(facts, ID).unwrap().unwrap()
    }

    /// A quantity of `cap`, or of all there is, with as many units new as it is over what is offered.
    fn set(facts: &[Fact], cap: f64, all: bool) -> Result<Vec<Event>, Stop> {
        let listing = folded(facts);
        let had = if listing.sold_out() { 0 } else { listing.cap };
        let more = cap - had as f64;
        let command = Command::Quantity {
            cap,
            follows: all,
            limits: None,
            added: (more > 0.0).then(|| (more, lock(&quote(Value::Null)).unwrap())),
        };
        command.decide(facts, &listing)
    }

    fn rejected<T>() -> Result<T, Stop> {
        Err(Stop::Refused(Refused::Rejected))
    }

    fn because<T>(why: &'static str) -> Result<T, Stop> {
        Err(Refused::Rejected.because(why))
    }

    #[test]
    fn only_a_null_asks_for_all_there_is() {
        for (body, cap) in [
            (json!({ "quantityCap": null }), None),
            (json!({}), Some(0.0)),
            (json!({ "quantityCap": " 0x3 " }), Some(3.0)),
            (json!({ "quantityCap": true }), Some(1.0)),
            (json!({ "quantityCap": 1.5 }), Some(1.5)),
        ] {
            let Asked::Quantity(asked) = asked(body.clone()).unwrap() else {
                panic!("a publish");
            };
            assert_eq!(asked.cap, cap, "{body}");
            assert_eq!(asked.limits, None);
        }
        let Asked::Quantity(none) = asked(json!({ "quantityCap": "ten" })).unwrap() else {
            panic!("a publish");
        };
        assert!(none.cap.unwrap().is_nan());
        let limits = json!({ "quantityCap": 2, "purchaseLimits": { "maxUnitsPerDay": "2" } });
        let Asked::Quantity(limits) = asked(limits).unwrap() else {
            panic!("a publish");
        };
        assert_eq!(limits.limits, Some([None, Some(2.0), None]));
        for step in [Step::Quantity, Step::Publish] {
            let told = Asked::read(step, "a b", &json!({}));
            assert_eq!(told, Err(Stop::Refused(Refused::Address)));
        }
    }

    #[test]
    fn a_quantity_is_asked_for_in_one_form() {
        let key = Key::given(KEY).unwrap();
        let hash = |body| {
            let request = asked(body).unwrap().request(ID);
            let attempt = Attempt::listing(&QUANTITY, ACCOUNT, &key, ID, &request);
            attempt.unwrap().metadata()["marketplaceAttempt"]["requestHash"].clone()
        };
        let three = hash(json!({ "quantityCap": 3 }));
        // The fee its seller was shown is no part of it.
        let same = json!({ "quantityCap": "3", "feeQuoteFingerprint": "old" });
        assert_eq!(hash(same), three);
        let limited = json!({ "quantityCap": 3, "purchaseLimits": {} });
        for other in [json!({ "quantityCap": null }), limited] {
            assert_ne!(hash(other), three);
        }
    }

    #[test]
    fn units_are_added_at_the_terms_of_now_and_the_newest_go_first() {
        let first = history(&[], &[]);
        let events = set(&first, 5.0, false).unwrap();
        let [(CAPPED, data)] = &events[..] else {
            panic!("{events:?}");
        };
        assert_eq!(data["quantityCap"], 5);
        assert_eq!(units(&data["feeLocks"]), [2, 3]);
        assert_eq!(data["feeLocks"][1]["feeQuoteFingerprint"], "new");
        assert_eq!(
            data["feeLocks"][1]["terms"]["marketplaceSalesFeeFixedAmount"],
            "0.50"
        );
        assert_eq!(data["termsScheduleId"], "sch_2");
        assert!(data.get("followsStock").is_none());

        let more = after(&first, &events);
        assert_eq!(folded(&more).cap, 5);
        for (cap, left) in [(4.0, vec![2, 2]), (2.0, vec![2]), (1.0, vec![1])] {
            let events = set(&more, cap, false).unwrap();
            assert_eq!(units(&events[0].1["feeLocks"]), left, "{cap}");
        }
        assert_eq!(set(&more, 5.0, false), Ok(Vec::new()));
        let events = set(&more, 5.0, true).unwrap();
        assert_eq!(events[0].1["followsStock"], true);
        assert_eq!(units(&events[0].1["feeLocks"]), [2, 3]);
        for cap in [0.0, -1.0, 1.5, f64::NAN, f64::INFINITY] {
            assert_eq!(set(&more, cap, false), because(CAP), "{cap}");
        }
        assert_eq!(set(&more, 2_147_483_648.0, false), because(OVER));
        let gone = history(&[], &[("withdrawn", json!({}))]);
        assert_eq!(set(&gone, 1.0, false), rejected());
    }

    #[test]
    fn a_quantity_keeps_the_limits_it_has_or_is_refused() {
        let own = |most: i64| {
            let limits = json!({ "maxUnitsPerOrder": most, "maxUnitsPerDay": null, "maxUnitsPerCustomerAccount": null });
            (
                "purchase-limits-updated",
                json!({ "purchaseLimits": limits }),
            )
        };
        let events = set(&history(&[], &[own(1)]), 1.0, false).unwrap();
        assert_eq!(events[0].1["purchaseLimits"]["maxUnitsPerOrder"], 1);
        assert_eq!(set(&history(&[], &[own(2)]), 1.0, false), rejected());
    }

    #[test]
    fn a_new_quantity_of_one_that_sold_is_all_new() {
        let sold = |before: Option<&str>| {
            let mut data = json!({ "reason": "quantity-sold" });
            if let Some(before) = before {
                data["reasonBeforeSold"] = before.into();
            }
            history(&[], &[("published", json!({})), ("paused", data)])
        };
        for (before, next) in [(None, CAPACITY), (Some("seller"), "seller")] {
            let events = set(&sold(before), 2.0, false).unwrap();
            let [(CAPPED, data), (PAUSED, paused)] = &events[..] else {
                panic!("{events:?}");
            };
            assert_eq!(units(&data["feeLocks"]), [2]);
            assert_eq!(data["feeLocks"][0]["feeQuoteFingerprint"], "new");
            assert_eq!(paused, &json!({ "reason": next }));
        }
        assert_eq!(sellable(&folded(&sold(None))), Err(Refused::SoldOut.into()));
    }

    #[test]
    fn terms_no_unit_can_have_lock_nothing() {
        let capped = lock(&quote("2".into())).unwrap();
        assert_eq!(capped["terms"]["marketplaceSalesFeeCapAmount"], "2.00");
        for cap in ["0.00", "none"] {
            assert_eq!(lock(&quote(cap.into())), None);
        }
        let mut odd = quote(Value::Null);
        odd["shipping_allowance_percentage_bps"] = 10_001.into();
        assert_eq!(lock(&odd), None);
    }

    #[test]
    fn a_listing_goes_on_sale_with_what_was_asked_of_it() {
        let asked_of = |hash: &str| json!({ "requirementHash": hash });
        let ready = [(
            "evidence-requirements-refreshed",
            refreshed(&asked_of("b")).1,
        )];
        let at = "2026-12-02T00:00:00.000Z";
        let publish = |facts: &[Fact], hash: &str| {
            let requirements = &asked_of(hash);
            Command::Publish { requirements, at }.decide(facts, &folded(facts))
        };
        let measured = [("productMeasureSnapshot", json!({ "x": 1 }))];
        let facts = history(&measured, &ready);
        let events = publish(&facts, "b").unwrap();
        let data = json!({ "listingId": ID, "sellerAccountId": ACCOUNT, "publishedAt": at });
        assert_eq!(events, [(PUBLISHED, data)]);
        assert_eq!(publish(&facts, "a"), because(JUDGED_BEFORE));
        assert_eq!(publish(&after(&facts, &events), "b"), because(ON_SALE));
        let unmeasured = [("productMeasureSnapshot", Value::Null)];
        let unmeasured = publish(&history(&unmeasured, &ready), "b");
        assert_eq!(unmeasured, because(UNMEASURED));
        let gone = [ready[0].clone(), ("withdrawn", json!({}))];
        assert_eq!(publish(&history(&measured, &gone), "b"), because(GONE));
        let card = json!({ "gradingCompany": "PSA", "certificationNumber": null });
        let slab = history(&[measured[0].clone(), ("gradedCard", card)], &ready);
        assert_eq!(publish(&slab, "b"), Err(Refused::Uncertified.into()));
    }

    #[test]
    fn units_on_sale_for_the_first_time_must_all_be_there() {
        let shelf = |offered: &[i64]| Shelf {
            item: "inv_1".into(),
            stream: "s".into(),
            version: 1,
            unnamed: Vec::new(),
            offered: offered.to_vec(),
        };
        let draft = history(&[], &[]);
        let follows = history(&[("followsStock", true.into())], &[]);
        let paused = [
            ("published", json!({})),
            ("paused", json!({ "reason": "seller" })),
        ];
        let paused = history(&[], &paused);
        let takes = |facts: &[Fact], on_sale: &[i64], left: i64| {
            let listing = folded(facts);
            let mut next = listing.clone();
            next.status = Status::Active;
            shelf(on_sale).takes(&listing, &next, facts, left)
        };
        // Each offers two.
        for (facts, on_sale, left, is_enough) in [
            (&draft, &[][..], 2, true),
            (&draft, &[], 1, false),
            (&draft, &[1], 2, false),
            (&follows, &[], 1, true),
            (&paused, &[], 1, true),
            (&paused, &[], 0, false),
            (&paused, &[1], 2, false),
            (&paused, &[1], 3, true),
        ] {
            assert_eq!(takes(facts, on_sale, left), is_enough, "{on_sale:?} {left}");
        }
        let (had, mut more) = (folded(&paused), folded(&paused));
        more.status = Status::Active;
        more.cap = 3;
        assert!(!shelf(&[]).takes(&had, &more, &paused, 2));
    }

    #[test]
    fn units_of_a_listing_that_waits_for_photos_are_offered() {
        let shelf = |offered: &[i64]| Shelf {
            item: "inv_1".into(),
            stream: "s".into(),
            version: 1,
            unnamed: Vec::new(),
            offered: offered.to_vec(),
        };
        let paused = |reason: &str| {
            let paused = json!({ "reason": reason });
            history(&[], &[("published", json!({})), ("paused", paused)])
        };
        // It offers two, and is to offer three.
        for (reason, others, left, is_enough) in [
            ("photos-missing", &[][..], 3, true),
            ("photos-missing", &[], 2, false),
            ("photos-missing", &[1], 4, true),
            ("photos-missing", &[1], 3, false),
            ("seller", &[1], 1, true),
        ] {
            let facts = paused(reason);
            let had = folded(&facts);
            let mut more = had.clone();
            more.cap = 3;
            let takes = shelf(others).takes(&had, &more, &facts, left);
            assert_eq!(takes, is_enough, "{reason} {others:?} {left}");
        }
    }

    #[test]
    fn an_items_stream_is_told_the_listings_it_does_not_name() {
        let mut shelf = Shelf {
            item: "inv_1".into(),
            stream: "s".into(),
            version: 0,
            unnamed: vec![ID.into()],
            offered: Vec::new(),
        };
        let registered = json!({ "inventoryItemId": "inv_1", "listingIds": [ID] });
        let committed = json!({ "inventoryItemId": "inv_1", "listingId": ID, "quantityCap": 3 });
        let both = [(REGISTERED, registered), (COMMITTED, committed)];
        assert_eq!(shelf.told(ID, 3), both);
        shelf.unnamed.clear();
        assert_eq!(shelf.told(ID, 3), both[1..]);
    }
}
