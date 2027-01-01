//! Many listings of one seller changed with one request: their prices, or that they go off sale. `listing-batch.ts`,
//! the routes of `route.ts` that send one, and the commands of `runtime.ts` behind them.
//!
//! Each listing is changed by itself, under the name of the batch or a name of its own. What became of each is
//! recorded beside the listings, so the same batch sent again changes only those that are not settled.

use crate::{
    attempts::is_id,
    batches::{self, Entry, Family, Outcome, Preparation, Reference, Says, Vector},
    changes::{self, Maker, currency, either, fields, is_closed, sent, text_of},
    commands::{self, Misnamed},
    documents,
    listing::{self, unread},
    listing_changes::{Refused, Stop, answered, off_sale, stored, take_off_sale},
    previews::{Terms, quote},
};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_commercial_terms_listing_terms::{self as terms, Resolved, Unquoted};
use chase_sets_event_store::{Pool, now};
use chase_sets_marketplace_inventory_supply_runner::listing::STREAM;
use chase_sets_marketplace_listing_command_runner::{
    Decision, Key, Price,
    attempt::{Attempt, price_hash},
    batch::{PACE, POLICY, pace},
    price,
};
use chase_sets_policy_documents::Stop as Unresolved;
use chase_sets_projection_runner::{Fact, js};
use http::HeaderMap;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

/// `MARKETPLACE_LISTING_BATCH_MAX_TARGETS`
const MOST: usize = 500;
/// What is told of a listing that was not changed, or may not have been.
pub const FAILED: &str = "Request failed.";

/// One listing of a batch, and the change of it.
struct Target {
    id: String,
    attempt: Attempt,
}

/// What became of one listing.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Decided {
    outcome: Outcome,
    /// The version the listing has then, as far as it is known.
    version: i64,
    /// It was so already.
    is_no_op: bool,
}

impl Decided {
    /// It may have been changed, and is sent again.
    const UNKNOWN: Self = Self::not(Outcome::Unknown);
    /// The batch is of another change of this listing.
    const CHANGED: Self = Self::not(Outcome::Conflict);

    const fn not(outcome: Outcome) -> Self {
        Self {
            outcome,
            version: 0,
            is_no_op: false,
        }
    }

    const fn done(version: i64) -> Self {
        Self {
            outcome: Outcome::Succeeded,
            version,
            is_no_op: false,
        }
    }

    /// `classifyListingFailure`: only what surely stored nothing is refused or was overtaken.
    fn failed(id: &str, stop: &Stop) -> Self {
        Self::not(match stop {
            Stop::Overtaken
            | Stop::Refused(Refused::Misnamed(Misnamed::Conflict | Misnamed::Unmatched)) => {
                Outcome::Conflict
            }
            // What waits for a request stores nothing yet, and can once that has ended.
            Stop::Awaited(_) | Stop::Refused(Refused::Misnamed(Misnamed::Incomplete)) => {
                Outcome::Unknown
            }
            Stop::Refused(_) | Stop::Because(..) | Stop::Told(_) => Outcome::Error,
            Stop::Unanswered(Failed(why)) | Stop::Failed(Failed(why)) => {
                tracing::warn!(
                    r#type = "marketplace.listing-batch.unsettled",
                    listing = %id,
                    reason = %why,
                    "A listing of a batch may not have been changed."
                );
                Outcome::Unknown
            }
        })
    }

    fn recorded(entry: &Entry) -> Self {
        Self {
            outcome: entry.outcome,
            version: entry.version,
            is_no_op: entry.is_no_op,
        }
    }

    fn of(self, target: &Target) -> Entry {
        let (attempt, request) = target.attempt.hashes();
        Entry {
            target: target.id.clone(),
            attempt: attempt.to_owned(),
            request: request.to_owned(),
            outcome: self.outcome,
            version: self.version,
            is_no_op: self.is_no_op,
        }
    }

    /// Puts it into an answer, by the word for what became of it.
    fn told(self, mut told: Value, word: &str) -> Value {
        told["outcome"] = word.into();
        told["version"] = self.version.into();
        if self.outcome != Outcome::Succeeded {
            told["message"] = FAILED.into();
        }
        told
    }
}

/// A batch as its caller names it.
#[derive(Clone, Copy)]
struct Batch<'a> {
    db: &'a Pool,
    maker: &'a Maker,
    family: &'static Family,
    name: &'a Key,
}

/// The targets of a batch by what is recorded of them. A listing that comes twice is changed once.
struct Admitted {
    prior: Vector,
    decided: HashMap<String, Decided>,
    /// Those to change now.
    open: Vec<usize>,
}

impl Batch<'_> {
    async fn recorded(&self) -> Option<Vector> {
        let (account, name) = (self.maker.account(), self.name.as_str());
        let read = batches::recorded(self.db, account, self.family.name, name).await;
        read.ok().flatten()
    }

    async fn record(&self, version: i64, entries: &[Entry]) -> Result<i64, changes::Stop> {
        let (name, says) = (self.name.as_str(), Says::Direct);
        batches::record(
            self.db,
            self.maker,
            self.family,
            name,
            version,
            says,
            entries,
        )
        .await
    }

    /// The first half of `runListingBatch`. None where what is recorded cannot be read: then nothing is changed.
    /// A form sends its listings under a name that can also be prepared, so they are recorded before any of them
    /// is changed.
    async fn admit(&self, targets: &[Target]) -> Option<Admitted> {
        let mut prior = self.recorded().await?;
        let firsts = firsts(targets);
        let is_reserved = batches::is_of_many(self.name.as_str(), self.family);
        if is_reserved && prior.preparation == Preparation::None {
            let new = firsts.iter().map(|at| &targets[*at]);
            let new = new.filter(|target| prior.of(&target.id).is_none());
            let new: Vec<_> = new.map(|target| Decided::UNKNOWN.of(target)).collect();
            if !new.is_empty() {
                match self.record(prior.version, &new).await {
                    Ok(version) => {
                        prior.version = version;
                        prior.entries.extend(new);
                    }
                    Err(_) => prior = self.recorded().await.unwrap_or_default(),
                }
            }
        }
        let (decided, open) = sorted(&prior, targets, &firsts, is_reserved);
        Some(Admitted {
            prior,
            decided,
            open,
        })
    }

    /// The second half: records what became of those that were changed, and tells it of every target.
    async fn settle(
        &self,
        targets: &[Target],
        admitted: Admitted,
        done: Vec<Decided>,
    ) -> Vec<Decided> {
        let Admitted {
            prior,
            mut decided,
            open,
        } = admitted;
        let mut news = Vec::new();
        for (at, done) in open.iter().zip(done) {
            let target = &targets[*at];
            decided.insert(target.id.clone(), done);
            let entry = done.of(target);
            if prior.of(&target.id) != Some(&entry) {
                news.push(entry);
            }
        }
        if !news.is_empty() && self.record(prior.version, &news).await.is_err() {
            // Another send may have been first, or this one after all. Only what is recorded settles it.
            let winner = self.recorded().await.unwrap_or_default();
            for at in &open {
                let target = &targets[*at];
                let settled = match winner.of(&target.id) {
                    Some(entry) if !entry.is_of(&target.attempt) => Decided::CHANGED,
                    Some(entry) if entry.outcome != Outcome::Unknown => Decided::recorded(entry),
                    _ => Decided::UNKNOWN,
                };
                decided.insert(target.id.clone(), settled);
            }
        }
        told(targets, &decided)
    }
}

/// The first target of each listing.
fn firsts(targets: &[Target]) -> Vec<usize> {
    let mut seen = HashSet::new();
    let firsts = targets.iter().enumerate();
    let firsts = firsts.filter(|(_, target)| seen.insert(target.id.as_str()));
    firsts.map(|(at, _)| at).collect()
}

/// Those that are settled, and those to change now. The rest, of which nothing could be recorded, stay unknown.
fn sorted(
    prior: &Vector,
    targets: &[Target],
    firsts: &[usize],
    is_reserved: bool,
) -> (HashMap<String, Decided>, Vec<usize>) {
    let mut decided = HashMap::new();
    let mut open = Vec::new();
    for at in firsts {
        let target = &targets[*at];
        let settled = match prior.of(&target.id) {
            Some(entry) if !entry.is_of(&target.attempt) => Decided::CHANGED,
            Some(entry) if entry.outcome != Outcome::Unknown => Decided::recorded(entry),
            None if prior.preparation != Preparation::None => Decided::CHANGED,
            None if is_reserved => continue,
            _ => {
                open.push(*at);
                continue;
            }
        };
        decided.insert(target.id.clone(), settled);
    }
    (decided, open)
}

/// What is told of each target, in the order they came in.
fn told(targets: &[Target], decided: &HashMap<String, Decided>) -> Vec<Decided> {
    let mut firsts: HashMap<&str, &Attempt> = HashMap::new();
    let told = targets.iter().map(|target| {
        let first = firsts.entry(&target.id).or_insert(&target.attempt);
        if first.hashes() != target.attempt.hashes() {
            return Decided::CHANGED;
        }
        let decided = decided.get(&target.id).copied();
        decided.unwrap_or(Decided::UNKNOWN)
    });
    told.collect()
}

/// `body.batchId ?? header`
fn name(headers: &HeaderMap, body: &Value) -> Result<Key, Misnamed> {
    let given = match body.get("batchId") {
        None | Some(Value::Null) => {
            let mut sent = headers.get_all("Idempotency-Key").iter();
            let first = sent.next().and_then(|name| name.to_str().ok());
            // One sent twice is read as both together, which is no name.
            first.filter(|_| sent.next().is_none())
        }
        Some(given) => given.as_str(),
    };
    given.and_then(Key::given).ok_or(Misnamed::Unnamed)
}

/// `parseListingLifecycleBatch`: listings that go off sale together, each of them once.
struct Many {
    name: Key,
    family: &'static Family,
    targets: Vec<Target>,
}

impl Many {
    fn read(headers: &HeaderMap, account: &str, body: &Value) -> Result<Self, Refused> {
        if !is_closed(body, &["batchId", "family", "listingIds"]) {
            return Err(Refused::Field);
        }
        let name = name(headers, body).map_err(Refused::Misnamed)?;
        let family = text_of(body, "family").and_then(Family::named);
        let family = family.filter(|family| family.is_of_many());
        let family = family.ok_or(Refused::Field)?;
        let ids = body["listingIds"].as_array();
        let ids = ids.filter(|ids| (1..=MOST).contains(&ids.len()));
        let ids = ids.ok_or(Refused::Address)?.iter().map(|id| {
            let id = id.as_str().map(js::trim).filter(|id| !id.is_empty());
            id.ok_or(Refused::Address)
        });
        let ids = ids.collect::<Result<Vec<_>, _>>()?;
        Self::of(name, family, account, &ids)
    }

    fn of(
        name: Key,
        family: &'static Family,
        account: &str,
        ids: &[&str],
    ) -> Result<Self, Refused> {
        let mut seen = HashSet::new();
        let ids = ids.iter().filter(|id| seen.insert(**id));
        let targets = ids.map(|id| {
            let attempt = off_sale(is_for_good(family), account, &name, id);
            Ok(Target {
                id: (*id).to_owned(),
                attempt: attempt.ok_or(Refused::Address)?,
            })
        });
        Ok(Self {
            targets: targets.collect::<Result<_, _>>()?,
            family,
            name,
        })
    }

    /// `applyListingBatch`
    async fn sent(&self, db: &Pool, maker: &Maker) -> Vec<Decided> {
        let batch = Batch {
            db,
            maker,
            family: self.family,
            name: &self.name,
        };
        let Some(admitted) = batch.admit(&self.targets).await else {
            return vec![Decided::UNKNOWN; self.targets.len()];
        };
        let is_for_good = is_for_good(self.family);
        let mut done = Vec::with_capacity(admitted.open.len());
        for at in &admitted.open {
            let Target { id, attempt } = &self.targets[*at];
            let taken = take_off_sale(db, maker, is_for_good, id, &self.name, attempt).await;
            done.push(match taken {
                Ok(done) => Decided {
                    is_no_op: done.is_no_op,
                    ..Decided::done(done.version)
                },
                Err(stop) => Decided::failed(id, &stop),
            });
        }
        batch.settle(&self.targets, admitted, done).await
    }
}

fn is_for_good(family: &Family) -> bool {
    family.name == "listing.withdraw"
}

/// `POST /account/listings/batch`
pub async fn change(
    db: &Pool,
    maker: &Maker,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let many = match Many::read(headers, maker.account(), &body) {
        Ok(many) => many,
        Err(refused) => return answered(Err(refused.into())),
    };
    let decided = many.sent(db, maker).await;
    let items = many.targets.iter().zip(decided).map(|(target, decided)| {
        decided.told(json!({ "targetId": target.id }), decided.outcome.word())
    });
    let items: Vec<_> = items.collect();
    let count = items.len();
    Ok(Answer::ok(json!({
        "batchId": many.name.as_str(),
        "family": many.family.name,
        "items": items,
        "total": count,
        "count": count,
    })))
}

/// `POST /account/listings/batch/retry`: sends again what is not settled of a batch, as the listings' own events
/// have it.
pub async fn retry(db: &Pool, maker: &Maker, body: Body) -> Result<Answer, Failed> {
    let body = match sent(body).await {
        Ok(body) => body.unwrap_or_default(),
        Err(refused) => return Ok(refused),
    };
    let reference = Reference::given(&body).filter(|reference| reference.is_bulk);
    let named = reference.and_then(|reference| Some((reference, Key::given(reference.batch)?)));
    let Some((reference, name)) = named else {
        return Ok(Misnamed::Unnamed.told());
    };
    let account = maker.account();
    let vector = batches::recorded(db, account, reference.family.name, reference.batch).await;
    let vector = vector.ok().flatten().unwrap_or_default();
    let items = batches::recovered(db, account, &reference, &vector).await;
    let known = items.as_ref().map(|_| &reference);
    let mut items = items.unwrap_or_default();
    let recovery = batches::told(known, &items);
    // Where one of them is ambiguous none is sent again.
    if recovery["phase"] == "ambiguous" || items.iter().all(|(_, outcome)| !is_open(*outcome)) {
        return Ok(Answer::ok(json!({ "recovery": recovery, "sent": [] })));
    }
    let open = items.iter().filter(|(_, outcome)| is_open(*outcome));
    let open: Vec<_> = open.map(|(id, _)| *id).collect();
    let many = match Many::of(name, reference.family, account, &open) {
        Ok(many) => many,
        Err(refused) => return answered(Err(refused.into())),
    };
    let decided = many.sent(db, maker).await;
    let mut sent = Vec::new();
    let unsettled = items.iter_mut().filter(|(_, outcome)| is_open(*outcome));
    for ((id, outcome), decided) in unsettled.zip(decided) {
        *outcome = decided.outcome;
        sent.push(json!({ "targetId": id, "outcome": outcome.word() }));
    }
    let recovery = batches::told(known, &items);
    Ok(Answer::ok(json!({ "recovery": recovery, "sent": sent })))
}

fn is_open(outcome: Outcome) -> bool {
    outcome == Outcome::Unknown
}

/// One price of a batch.
struct Priced {
    price: Price,
    /// The fee the seller was shown.
    shown: Option<String>,
    key: Key,
    /// The hash its caller says the change has.
    hash: Option<String>,
}

const PRICED: [&str; 10] = [
    "listingId",
    "listing_id",
    "priceAmount",
    "price_amount",
    "priceCurrencyCode",
    "price_currency_code",
    "feeQuoteFingerprint",
    "fee_quote_fingerprint",
    "idempotencyKey",
    "requestHash",
];

/// `parseBulkListingPriceUpdates`
fn prices(headers: &HeaderMap, body: &Value) -> Result<(Key, Vec<Priced>), Stop> {
    if !is_closed(body, &["batchId", "updates"]) {
        return Err(Refused::Field.into());
    }
    let name = name(headers, body)?;
    let mut prices = Vec::new();
    for row in body["updates"].as_array().into_iter().flatten() {
        prices.extend(Priced::read(&name, row)?);
    }
    Ok((name, prices))
}

impl Priced {
    /// None for a row without a listing.
    fn read(batch: &Key, row: &Value) -> Result<Option<Self>, Stop> {
        // The fields of a list are its places.
        let is_list = row.as_array().is_some_and(|list| !list.is_empty());
        if is_list || !is_closed(row, &PRICED) {
            return Err(Refused::Field.into());
        }
        if !row.is_object() {
            return Ok(None);
        }
        let hash = match row.get("requestHash") {
            None => None,
            Some(hash) => {
                let hash = hash.as_str().filter(|hash| batches::is_hash(hash));
                Some(hash.ok_or(Misnamed::Unnamed)?.to_owned())
            }
        };
        let key = match row.get("idempotencyKey") {
            None => batch.clone(),
            Some(key) => {
                let key = key.as_str().and_then(Key::given);
                key.ok_or(Misnamed::Unnamed)?
            }
        };
        let text = |first, second| {
            let text = coerce::text(either(row, first, second));
            text.ok_or_else(|| Failed("a price of a batch has no text".into()))
        };
        let listing = js::trim(&text("listingId", "listing_id")?).to_owned();
        let amount = text("priceAmount", "price_amount")?;
        let code = text("priceCurrencyCode", "price_currency_code")?;
        if listing.is_empty() {
            return Ok(None);
        }
        if currency(Some(&code.as_str().into())).is_none() {
            return Err(Refused::Currency.into());
        }
        let shown = either(row, "feeQuoteFingerprint", "fee_quote_fingerprint");
        Ok(Some(Self {
            shown: shown.and_then(Value::as_str).map(str::to_owned),
            price: Price {
                listing,
                amount,
                currency: code,
            },
            key,
            hash,
        }))
    }

    /// Its attempt, or what is told of it without one. Of an id nothing can have none is recorded.
    fn attempt(&self, account: &str) -> Result<Attempt, Decided> {
        if !is_id(&self.price.listing) {
            return Err(Decided::not(Outcome::Error));
        }
        let is_other = |hash: &String| *hash != price_hash(&self.price);
        if self.hash.as_ref().is_some_and(is_other) {
            return Err(Decided::CHANGED);
        }
        Attempt::price(account, &self.key, &self.price).ok_or(Decided::UNKNOWN)
    }
}

/// `POST /account/listings/prices/bulk`
pub async fn price(
    db: &Pool,
    terms: &Terms,
    maker: &Maker,
    headers: &HeaderMap,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let (name, prices) = match prices(headers, &body) {
        Ok(read) => read,
        Err(stop) => return answered(Err(stop)),
    };
    let (mut targets, mut asked) = (Vec::new(), Vec::new());
    // Of each price which target it is, or what is told of it without one.
    let mut rows = Vec::with_capacity(prices.len());
    for row in &prices {
        rows.push(row.attempt(maker.account()).map(|attempt| {
            let id = row.price.listing.clone();
            targets.push(Target { id, attempt });
            asked.push(row);
            targets.len() - 1
        }));
    }
    let decided = match Family::named("listing.update-price") {
        Some(family) if !prices.is_empty() => {
            let batch = Batch {
                db,
                maker,
                family,
                name: &name,
            };
            batch.price(terms, &targets, &asked).await
        }
        _ => Vec::new(),
    };
    let items = prices.iter().zip(rows).map(|(row, target)| {
        let decided = target.map_or_else(|told| told, |at| decided[at]);
        let word = match decided.outcome {
            Outcome::Succeeded if decided.is_no_op => "no_op",
            Outcome::Succeeded => "applied",
            outcome => outcome.word(),
        };
        decided.told(json!({ "listingId": row.price.listing }), word)
    });
    let items: Vec<_> = items.collect();
    let count = items.len();
    Ok(Answer::ok(
        json!({ "items": items, "total": count, "count": count }),
    ))
}

impl Batch<'_> {
    async fn price(&self, terms: &Terms, targets: &[Target], asked: &[&Priced]) -> Vec<Decided> {
        let Some(admitted) = self.admit(targets).await else {
            return vec![Decided::UNKNOWN; targets.len()];
        };
        let open = admitted.open.iter().map(|at| (&targets[*at], asked[*at]));
        let done = self.priced(terms, &open.collect::<Vec<_>>()).await;
        self.settle(targets, admitted, done).await
    }

    /// `driveBulkPriceUpdates`: one price after another, at the pace the policy sets.
    async fn priced(&self, of: &Terms, open: &[(&Target, &Priced)]) -> Vec<Decided> {
        let policy = match documents::in_force(self.db, POLICY, &now()).await {
            Ok(policy) => policy.map_or(Some(PACE), |policy| pace(&policy.value)),
            Err(_) => None,
        };
        let Some((size, pause)) = policy else {
            return vec![Decided::UNKNOWN; open.len()];
        };
        let mut quotes = Quotes {
            of,
            account: self.maker.account(),
            resolved: None,
        };
        let mut done = Vec::with_capacity(open.len());
        for (count, (target, asked)) in open.iter().enumerate() {
            if count > 0 && count % size == 0 {
                tokio::time::sleep(Duration::from_millis(pause)).await;
            }
            let priced = self.priced_one(&mut quotes, target, asked).await;
            done.push(priced.unwrap_or_else(|stop| Decided::failed(&target.id, &stop)));
        }
        done
    }

    async fn priced_one(
        &self,
        quotes: &mut Quotes<'_>,
        target: &Target,
        asked: &Priced,
    ) -> Result<Decided, Stop> {
        let (db, account) = (self.db, self.maker.account());
        let Target { id, attempt } = target;
        let stream = format!("{STREAM}{id}");
        let begun = commands::begun(db, account, &asked.key, id, attempt, &stream);
        let (history, earlier) = begun.await?;
        if let Some(last) = earlier {
            return Ok(Decided::done(last.version));
        }
        let facts = &history.facts;
        let version = facts.len() as i64;
        sellable(facts, id, account)?;
        let quoted = quotes.allow(&asked.price.amount, asked.shown.as_deref());
        let decided = price::decide(facts, account, &asked.price, quoted.await?);
        let Some(data) = decided.map_err(undecided)? else {
            return Ok(Decided {
                is_no_op: true,
                ..Decided::done(version)
            });
        };
        let event = (price::UPDATED, data);
        match stored(db, self.maker, id, &stream, version, attempt, event).await {
            Ok(stored) => Ok(Decided::done(version + stored.len() as i64)),
            // Another send of it may have been first.
            Err(Stop::Overtaken) => {
                let first = commands::stored_after_all(db, &stream, attempt).await;
                Ok(first.map_or(
                    Decided {
                        version,
                        ..Decided::CHANGED
                    },
                    |last| Decided::done(last.version),
                ))
            }
            Err(stop) => Err(stop),
        }
    }
}

/// Whether the seller has such a listing here, which is asked before the terms are.
fn sellable(facts: &[Fact], id: &str, account: &str) -> Result<(), Stop> {
    let listing = listing::folded(facts, id)?;
    let listing = listing.filter(|listing| listing.account == account);
    let listing = listing.ok_or(Refused::Missing)?;
    let has_price = listing.amount().map_err(unread)?.is_some();
    match listing.native && has_price {
        true => Ok(()),
        false => Err(Refused::Rejected.into()),
    }
}

fn undecided(decision: Decision) -> Stop {
    match decision {
        Decision::Refused(_) => Refused::Rejected.into(),
        _ => Failed("a listing's price could not be decided".into()).into(),
    }
}

/// The seller's terms, looked up once for all prices.
struct Quotes<'a> {
    of: &'a Terms,
    account: &'a str,
    resolved: Option<Resolved>,
}

impl Quotes<'_> {
    /// Whether the terms allow a price, and come to the fee the seller was shown, if any. The outer failure is
    /// the database's.
    async fn allow(
        &mut self,
        amount: &str,
        shown: Option<&str>,
    ) -> Result<Result<(), Decision>, Failed> {
        let at = now();
        let quoted = match &self.resolved {
            Some(resolved) => resolved.of_amount(amount),
            None => {
                let accounts = Some(&self.of.accounts);
                terms::resolve(&self.of.db, accounts, self.account, amount, &at).await
            }
        };
        let refused = |words: &str| Ok(Err(Decision::Refused(words.into())));
        let resolved = match quoted {
            Ok(resolved) => resolved,
            Err(Unquoted::Fee) => return refused(price::BELOW_FEE),
            Err(Unquoted::Stopped(Unresolved::Failed(failed))) => return Err(failed),
            Err(_) => return refused(price::TERMS),
        };
        let shown = shown.filter(|shown| !shown.is_empty());
        let is_other =
            shown.is_some_and(|shown| quote(&resolved, &at)["fee_quote_fingerprint"] != shown);
        self.resolved = Some(resolved);
        match is_other {
            true => refused("The seller was shown another fee."),
            false => Ok(Ok(())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::tests::{ACCOUNT, NAME};
    use chase_sets_marketplace_listing_command_runner::attempt::fingerprint;

    fn key() -> Key {
        Key::given(NAME).unwrap()
    }

    fn many(body: &Value) -> Result<Vec<String>, Refused> {
        let many = Many::read(&HeaderMap::new(), ACCOUNT, body)?;
        Ok(many.targets.into_iter().map(|target| target.id).collect())
    }

    #[test]
    fn what_is_wrong_with_a_batch_first_is_told_first() {
        let unnamed = Refused::Misnamed(Misnamed::Unnamed);
        let of = |family: &str, ids: Value| json!({ "batchId": NAME, "family": family, "listingIds": ids });
        for (body, why) in [
            (json!({ "listings": [], "batchId": 7 }), Refused::Field),
            (json!({ "batchId": 7, "family": "x" }), unnamed),
            (json!({ "family": "x" }), unnamed),
            (of("listing.publish", json!(["lst_1"])), Refused::Field),
            (json!({ "batchId": NAME, "listingIds": [] }), Refused::Field),
            (of("listing.pause", json!([])), Refused::Address),
            (of("listing.pause", json!("lst_1")), Refused::Address),
            (of("listing.pause", json!(["lst_1", " "])), Refused::Address),
            (of("listing.pause", json!(["lst_1", 7])), Refused::Address),
            (of("listing.pause", json!(["lst 1"])), Refused::Address),
            (
                of("listing.pause", json!(vec!["lst_1"; 501])),
                Refused::Address,
            ),
        ] {
            assert_eq!(many(&body), Err(why), "{body}");
        }
        let twice = of("listing.withdraw", json!([" lst_2 ", "lst_1", "lst_2"]));
        assert_eq!(many(&twice), Ok(vec!["lst_2".into(), "lst_1".into()]));
        let mut headers = HeaderMap::new();
        headers.insert("Idempotency-Key", NAME.parse().unwrap());
        assert!(name(&headers, &json!({ "batchId": null })).is_ok());
        assert!(name(&headers, &json!({ "batchId": "" })).is_err());
        headers.append("Idempotency-Key", NAME.parse().unwrap());
        assert!(name(&headers, &json!({})).is_err());
    }

    fn read(updates: Value) -> Result<Vec<Priced>, Stop> {
        let body = json!({ "batchId": NAME, "updates": updates });
        prices(&HeaderMap::new(), &body).map(|(_, prices)| prices)
    }

    #[test]
    fn prices_are_read_by_either_name_and_no_listing_is_none() {
        let read_all = |updates| read(updates).ok().unwrap();
        let one =
            json!({ "listing_id": " lst_1 ", "price_amount": 9, "price_currency_code": "usd" });
        let first = &read_all(json!([one]))[0];
        assert_eq!(first.price.listing, "lst_1");
        assert_eq!(first.price.amount, "9");
        assert_eq!((first.key.as_str(), &first.shown), (NAME, &None));
        let none = json!([null, 7, "lst_1", [], {}, { "listingId": " " }]);
        assert!(read_all(none).is_empty());
        assert!(read_all(json!("lst_1")).is_empty());
        let unnamed = Refused::Misnamed(Misnamed::Unnamed);
        for (row, why) in [
            (json!(["lst_1"]), Refused::Field),
            (json!({ "listing": "lst_1" }), Refused::Field),
            (json!({ "requestHash": null }), unnamed),
            (json!({ "requestHash": "x", "listingId": "" }), unnamed),
            (json!({ "idempotencyKey": null }), unnamed),
            (json!({ "listingId": "lst_1" }), Refused::Currency),
        ] {
            let told = read(json!([row])).err();
            assert_eq!(told, Some(Stop::Refused(why)), "{row}");
        }
        let odd = read(json!([{ "listingId": { "toString": 1, "valueOf": 1 } }]));
        assert!(matches!(odd.err(), Some(Stop::Failed(_))));
    }

    #[test]
    fn a_price_is_of_the_hash_its_caller_gives() {
        let of = |listing: &str, hash: Option<&str>| {
            let asked = Priced {
                price: Price {
                    listing: listing.into(),
                    amount: "09.50".into(),
                    currency: "USD".into(),
                },
                shown: None,
                key: key(),
                hash: hash.map(str::to_owned),
            };
            asked.attempt(ACCOUNT)
        };
        let attempt = of("lst_1", None).ok().unwrap();
        let hash = Some(attempt.hashes().1);
        assert!(of("lst_1", hash).is_ok());
        assert_eq!(of("lst_2", hash).err(), Some(Decided::CHANGED));
        for hash in [None, hash] {
            let refused = Decided::not(Outcome::Error);
            assert_eq!(of("lst 1", hash).err(), Some(refused));
        }
    }

    fn target(id: &str, is_for_good: bool) -> Target {
        Target {
            id: id.into(),
            attempt: off_sale(is_for_good, ACCOUNT, &key(), id).unwrap(),
        }
    }

    fn entry(id: &str, outcome: Outcome) -> Entry {
        Decided::not(outcome).of(&target(id, false))
    }

    #[test]
    fn a_settled_listing_is_not_changed_again() {
        let targets = ["lst_1", "lst_2", "lst_3", "lst_4", "lst_1"].map(|id| target(id, false));
        let mut other = entry("lst_3", Outcome::Unknown);
        other.request = "0".repeat(64);
        let mut prior = Vector {
            version: 1,
            entries: vec![
                entry("lst_1", Outcome::Error),
                entry("lst_2", Outcome::Unknown),
                other,
            ],
            preparation: Preparation::None,
        };
        let firsts = firsts(&targets);
        assert_eq!(firsts, [0, 1, 2, 3]);
        let (error, unknown) = (Decided::not(Outcome::Error), Decided::UNKNOWN);
        for (preparation, is_reserved, open, last) in [
            (Preparation::None, false, vec![1, 3], unknown),
            // Of one that could not be recorded nothing is done.
            (Preparation::None, true, vec![1], unknown),
            // What a form prepared has no other listings.
            (Preparation::Possible, true, vec![1], Decided::CHANGED),
            (Preparation::Recorded, false, vec![1], Decided::CHANGED),
        ] {
            prior.preparation = preparation;
            let (decided, to_do) = sorted(&prior, &targets, &firsts, is_reserved);
            assert_eq!(to_do, open);
            let all = [error, unknown, Decided::CHANGED, last, error];
            assert_eq!(told(&targets, &decided), all, "{preparation:?}");
        }
    }

    #[test]
    fn the_same_listing_for_something_else_is_a_conflict() {
        let targets = [target("lst_1", false), target("lst_1", true)];
        let done = Decided::done(4);
        let decided = HashMap::from([("lst_1".to_owned(), done)]);
        assert_eq!(told(&targets, &decided), [done, Decided::CHANGED]);
    }

    #[test]
    fn a_change_that_may_be_stored_stays_unknown() {
        for (stop, outcome) in [
            (Stop::Overtaken, Outcome::Conflict),
            (Stop::Awaited("a request"), Outcome::Unknown),
            (Misnamed::Conflict.into(), Outcome::Conflict),
            (Misnamed::Incomplete.into(), Outcome::Unknown),
            (Misnamed::Unnamed.into(), Outcome::Error),
            (Refused::Missing.into(), Outcome::Error),
            (Failed("gone".into()).into(), Outcome::Unknown),
        ] {
            assert_eq!(Decided::failed("lst_1", &stop), Decided::not(outcome));
        }
    }

    #[test]
    fn a_target_is_recorded_as_its_attempt() {
        let entry = entry("lst_1", Outcome::Unknown);
        let of = fingerprint(ACCOUNT, "listing.pause", "listing", "lst_1", NAME);
        assert_eq!(entry.attempt, of);
        assert!(entry.is_of(&target("lst_1", false).attempt));
        assert!(!entry.is_of(&target("lst_1", true).attempt));
    }
}
