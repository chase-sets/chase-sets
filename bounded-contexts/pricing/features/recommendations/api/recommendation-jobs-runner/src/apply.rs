//! `applyRecommendations`: what Marketplace is asked for each recommendation a
//! seller chose, and what its answers make of the job.
use crate::recommendation::{Event, Recommendation, Refused, Stream, number, stream};
use chase_sets_marketplace_listing_command_runner::{Creation, Decision, Key, Listed, Price, Sent};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;

/// The action that lists an item. The others change a listing's price.
pub const CREATE: &str = "draft-listing-create";

const UNPRICED: &str = "Recommendation is missing a recommended price.";
const NO_LISTING: &str = "Recommendation is missing a listing target.";
const NEWER: &str = "Another recommendation for this listing is newer, so this one was not used.";
const NO_CURRENCY: &str = "Listing price is incomplete. A seller-authored currency is required.";
const NO_ITEM: &str = "Recommendation is missing an inventory target.";
const NO_CAP: &str = "Recommendation is missing a draft quantity cap.";
const NOT_FOUND: &str = "Listing not found.";
const NOT_SHOWN: &str = "Check the suggested price, then apply it again.";
const CHANGED: &str = "The suggested price has changed. Check it, then apply it again.";
const LISTING_CHANGED: &str = "The listing's price has changed since this was recommended. \
                               Choose Refresh to update the suggestions, then choose again.";
const WITHDRAWN: &str = "The listing made from this recommendation was withdrawn. \
                         To sell this item, create a new listing.";
const DIFFERENT: &str = "This item already has a listing with a different price or quantity. \
                         Change that listing instead.";

/// A recommendation as its seller's feed has it, which may be behind its stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Chosen {
    /// Its place among those the job's asker named, by which the job remembers it.
    pub place: usize,
    pub recommendation: String,
    pub action: String,
    pub listing: Option<String>,
    /// Whether that listing's price has a currency.
    pub priced: bool,
    /// Whether it was applied or dismissed.
    pub settled: bool,
}

/// What an apply goes by beside the recommendations.
#[derive(Debug, Clone, Default)]
pub struct Request {
    /// The prices the seller was shown, by recommendation.
    pub approved: HashMap<String, Value>,
    /// When it was first worked on and when it was asked, in milliseconds.
    pub started: i64,
    pub created: i64,
    pub attempt: i32,
}

/// What Marketplace is asked for a recommendation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Command {
    Price(Price),
    Create(Creation),
}

/// A command and what its listing must be for it to be sent.
#[derive(Debug, Clone, PartialEq)]
pub struct Ask {
    pub command: Command,
    /// The listing's price when this was recommended.
    against: Option<f64>,
    /// The listing's price as the seller saw it, or why the recommended one is not
    /// what the seller agreed to.
    approval: Result<Option<f64>, &'static str>,
}

/// What an apply does for one recommendation.
#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub place: usize,
    pub recommendation: String,
    /// The recommended price, with two decimals, if there is one.
    pub amount: Option<String>,
    /// Or what becomes of it without asking Marketplace.
    pub ask: Result<Ask, End>,
}

/// What became of a recommendation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum End {
    /// Its listing has what it recommended.
    Applied,
    /// It was applied or dismissed meanwhile, for another request.
    Handled,
    /// In these words.
    Refused(String),
    /// Nobody can say. It stays as it is, for its seller to apply again.
    Unconfirmed,
}

impl End {
    fn refused(words: &str) -> Self {
        Self::Refused(words.into())
    }

    /// What Marketplace's answer makes of it. One from an earlier send names the
    /// version of that write, and the listing's price is another one since.
    fn of(sent: Sent<Self>) -> Self {
        let (seen, decision) = match sent {
            Sent::Judged(end) => return end,
            Sent::Decided { seen, decision } => (seen, decision),
        };
        match decision {
            Decision::Succeeded { version, no_op } if no_op || version > seen => Self::Applied,
            Decision::Succeeded { .. } => Self::refused(LISTING_CHANGED),
            Decision::Refused(words) => Self::Refused(words),
            Decision::Conflict(_) | Decision::Unknown => Self::Unconfirmed,
        }
    }
}

impl Command {
    pub fn listing(&self) -> &str {
        match self {
            Self::Price(price) => &price.listing,
            Self::Create(asked) => &asked.listing,
        }
    }

    fn price(&self) -> (&str, &str) {
        match self {
            Self::Price(price) => (&price.amount, &price.currency),
            Self::Create(asked) => (&asked.amount, &asked.currency),
        }
    }

    /// `pricingRecommendationAttemptKey`: another send of the same request finds
    /// what the first one did, unless its price is another one.
    pub fn key(&self, seller: &str, job: &str, recommendation: &str) -> Key {
        let (amount, currency) = self.price();
        let request = "pricing-recommendation-request";
        Key::of(
            "pricing_rec",
            &[request, seller, job, recommendation, amount, currency],
        )
    }
}

impl Ask {
    /// What became of the command. Marketplace writes a currency code its own way,
    /// so a draft just made only has the recommended one if that is written alike.
    pub fn end(&self, sent: Sent<End>) -> End {
        let drafted = matches!(
            (&self.command, &sent),
            (Command::Create(_), Sent::Decided { .. })
        );
        let (_, currency) = self.command.price();
        match End::of(sent) {
            End::Applied if drafted && !currency.bytes().all(|b| b.is_ascii_uppercase()) => {
                End::refused(DIFFERENT)
            }
            end => end,
        }
    }

    /// What the seller's own listing settles, or none if the command is to be sent:
    /// a price only over the one the seller agreed to replace.
    pub fn judge(&self, listed: Option<&Listed>) -> Option<End> {
        let (amount, currency) = self.command.price();
        let has = |listed: &Listed, amount: Option<f64>| {
            number(&json!(listed.amount)) == amount && listed.currency.as_deref() == Some(currency)
        };
        let recommended = listed.is_some_and(|listed| has(listed, number(&json!(amount))));
        match (&self.command, listed) {
            (Command::Price(_), None) => Some(End::refused(NOT_FOUND)),
            (Command::Price(_), Some(_)) if recommended => Some(End::Applied),
            (Command::Price(_), Some(listed)) => {
                let seen = match self.approval {
                    Ok(seen) => seen,
                    Err(words) => return Some(End::refused(words)),
                };
                let stands = has(listed, self.against) && has(listed, seen);
                (!stands).then(|| End::refused(LISTING_CHANGED))
            }
            (Command::Create(_), None) => self.approval.err().map(End::refused),
            (Command::Create(_), Some(listed)) if listed.withdrawn => Some(End::refused(WITHDRAWN)),
            (Command::Create(asked), Some(listed)) => {
                let same = recommended && listed.cap == asked.cap;
                Some(if same {
                    End::Applied
                } else {
                    End::refused(DIFFERENT)
                })
            }
        }
    }
}

impl Step {
    /// The mark that tells the recommendation its `end`, and what then became of
    /// it. A refusal is only marked at the price it is about: another one was
    /// recommended since where that leaves the recommendation open.
    pub fn mark(
        &self,
        held: &Recommendation,
        end: &End,
        now: &str,
    ) -> Result<(End, Option<Event>), Refused> {
        let amount = self.amount.as_deref();
        Ok(match (end, &self.ask) {
            (End::Applied, Ok(ask)) => {
                let marked = held.applied(ask.command.listing(), amount, now)?;
                (End::Applied, marked)
            }
            (End::Refused(words), _) => match held.failed(words, amount, now)? {
                None if held.open() => (End::refused(CHANGED), held.failed(CHANGED, None, now)?),
                None if held.settled() => (End::Handled, None),
                marked => (end.clone(), marked),
            },
            _ => (end.clone(), None),
        })
    }
}

/// `listingIdForPricingRecommendation`: the one listing a recommendation makes
/// after it was applied so often.
fn listing_id(recommendation: &str, applied: usize) -> String {
    let mut id = String::from("lst_pricing_");
    let mut gap = false;
    for c in recommendation.chars() {
        let kept = c.is_ascii_alphanumeric() || c == '_';
        if kept || !gap {
            id.push(if kept { c } else { '_' });
        }
        gap = !kept;
    }
    if applied > 0 {
        id.push_str(&format!("_{}", applied + 1));
    }
    id
}

/// Whom a job told what became of them, by their places among those its asker named.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Told(Vec<(usize, End)>);

/// Where a job's progress keeps `Told`.
pub const TOLD: &str = "told";

impl Told {
    /// What a job had saved. Nothing for one that does not say, which starts over:
    /// Marketplace and the marks say what was done for that one.
    pub fn saved(progress: &Value) -> Self {
        let told = progress.get(TOLD).cloned();
        told.and_then(|told| serde_json::from_value(told).ok())
            .unwrap_or_default()
    }

    pub fn completed(&self) -> usize {
        self.0.len()
    }

    pub fn add(&mut self, place: usize, end: End) {
        self.0.push((place, end));
    }

    /// The progress it is saved in, with what that says already.
    pub fn save(&self, mut progress: Value) -> Value {
        progress[TOLD] = json!(self);
        progress
    }

    fn has(&self, place: usize) -> bool {
        self.0.iter().any(|(told, _)| *told == place)
    }
}

/// The recommendations a job had nothing left to do for: applied since it began,
/// or handled for another request.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Settled {
    pub applied: usize,
    pub handled: usize,
}

/// `PricingRecommendationApplyResult`, of a job that named `asked`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome<'a> {
    applied: usize,
    handled: usize,
    refused: Vec<(&'a str, &'a str)>,
    unconfirmed: Vec<&'a str>,
}

impl<'a> Outcome<'a> {
    pub fn of(settled: Settled, told: &'a Told, asked: &[&'a str]) -> Self {
        let Settled { applied, handled } = settled;
        let (refused, unconfirmed) = (Vec::new(), Vec::new());
        let mut all = Self {
            applied,
            handled,
            refused,
            unconfirmed,
        };
        for (place, end) in &told.0 {
            let id = asked.get(*place).copied().unwrap_or_default();
            match end {
                End::Applied => all.applied += 1,
                End::Handled => all.handled += 1,
                End::Refused(words) => all.refused.push((id, words)),
                End::Unconfirmed => all.unconfirmed.push(id),
            }
        }
        all
    }

    /// What the job has so far.
    pub fn result(&self) -> Value {
        let mut result = json!({
            "appliedCount": self.applied,
            "failedCount": self.refused.len(),
        });
        if self.handled > 0 {
            result["alreadyHandledCount"] = json!(self.handled);
        }
        if !self.unconfirmed.is_empty() {
            result["unconfirmedRecommendationIds"] = json!(self.unconfirmed);
        }
        result
    }

    /// What it has in the end: also why it refused what it refused.
    pub fn whole(&self) -> Value {
        let mut result = self.result();
        if !self.refused.is_empty() {
            let refusal =
                |(id, reason): &(&str, &str)| json!({ "recommendationId": id, "reason": reason });
            let refused: Vec<_> = self.refused.iter().map(refusal).collect();
            result["refusedRecommendations"] = json!(refused);
        }
        result
    }

    /// `appliedRecommendationsMessage`.
    pub fn message(&self) -> String {
        let (applied, refused) = (self.applied, self.refused.len());
        let unconfirmed = self.unconfirmed.len();
        let applied = match applied {
            0 if refused + unconfirmed == 0 => "Nothing to apply.".into(),
            0 => String::new(),
            1 => "1 recommendation applied.".into(),
            _ => format!("{applied} recommendations applied."),
        };
        let refused = match refused {
            0 => String::new(),
            1 => "1 wasn't applied. The reason is next to it.".into(),
            _ => format!("{refused} weren't applied. The reason is next to each one."),
        };
        let unconfirmed = match unconfirmed {
            0 => String::new(),
            1 => "1 couldn't be confirmed. Check its price, then try again.".into(),
            _ => {
                format!("{unconfirmed} couldn't be confirmed. Check their prices, then try again.")
            }
        };
        sentences(&[applied, refused, handled(self.handled), unconfirmed])
    }
}

/// `dismissedRecommendationsMessage`.
pub fn dismissed_message(dismissed: i64, failed: i64, settled: i64) -> String {
    let done = match dismissed {
        0 if failed == 0 => "Nothing to dismiss.".into(),
        0 => String::new(),
        1 => "1 recommendation dismissed.".into(),
        _ => format!("{dismissed} recommendations dismissed."),
    };
    let failed = match failed {
        0 => String::new(),
        _ => format!("{failed} couldn't be dismissed. Try again."),
    };
    let settled = usize::try_from(settled).unwrap_or(0);
    sentences(&[done, failed, handled(settled)])
}

fn handled(count: usize) -> String {
    match count {
        0 => String::new(),
        1 => "1 was already applied or dismissed.".into(),
        _ => format!("{count} were already applied or dismissed."),
    }
}

fn sentences(of: &[String]) -> String {
    let said = of.iter().map(String::as_str);
    let said: Vec<_> = said.filter(|sentence| !sentence.is_empty()).collect();
    said.join(" ")
}

/// What is left of a job for this attempt at it, by what the `streams` of the
/// `rows` say now, and what was settled without it. None is a stream that cannot be
/// read.
///
/// Each attempt begins with another step, so one that ends every attempt does not
/// keep the others from their turn.
pub fn plan(
    rows: &[Chosen],
    streams: &HashMap<String, Option<Stream>>,
    request: &Request,
    told: &Told,
) -> (Vec<Step>, Settled) {
    let bare = Stream::default();
    let of = |row: &Chosen| match streams.get(&stream(&row.recommendation)) {
        Some(held) => held.as_ref(),
        None => Some(&bare),
    };
    let held: Vec<_> = rows.iter().map(of).collect();
    let newest = newest(rows, &held);
    let (mut steps, mut settled) = (Vec::new(), Settled::default());
    for (at, (row, held)) in rows.iter().zip(held).enumerate() {
        if told.has(row.place) {
            continue;
        }
        let applied = held.and_then(|held| held.applied_at);
        let settles = |held: &Stream| held.recommendation.settled();
        if applied >= Some(request.started) {
            settled.applied += 1;
        } else if applied >= Some(request.created) || row.settled || held.is_some_and(settles) {
            settled.handled += 1;
        } else {
            let is_newest = match row.listing() {
                Some(listing) if row.action != CREATE => newest[listing].map(|own| own == at),
                _ => Some(true),
            };
            steps.push(row.step(held.zip(is_newest), request));
        }
    }
    let first = usize::try_from(request.attempt - 1).unwrap_or(0);
    let count = steps.len().max(1);
    steps.rotate_left(first % count);
    (steps, settled)
}

/// Which of the rows for one listing recommended its price last, whatever became of
/// it: an older price is never put over a newer one. None where one of them cannot
/// be read, because that one may be the newest.
fn newest<'a>(rows: &'a [Chosen], held: &[Option<&Stream>]) -> HashMap<&'a str, Option<usize>> {
    let mut newest = HashMap::new();
    for (at, row) in rows.iter().enumerate() {
        let Some(listing) = row.listing().filter(|_| row.action != CREATE) else {
            continue;
        };
        let last: &mut Option<usize> = newest.entry(listing).or_insert(Some(at));
        *last = match (last.and_then(|last| held[last]), held[at]) {
            (Some(before), Some(own)) if own.suggested > before.suggested => Some(at),
            (Some(_), Some(_)) => *last,
            _ => None,
        };
    }
    newest
}

impl Chosen {
    fn listing(&self) -> Option<&str> {
        self.listing
            .as_deref()
            .filter(|listing| !listing.is_empty())
    }

    /// By what it recommends and whether it is the newest for its listing, or
    /// none where that cannot be read.
    fn step(&self, held: Option<(&Stream, bool)>, request: &Request) -> Step {
        let amount = held.and_then(|(held, _)| held.recommendation.amount());
        let ask = match held {
            Some((held, newest)) => self.ask(held, newest, amount.as_deref(), request),
            None => Err(End::Unconfirmed),
        };
        Step {
            place: self.place,
            recommendation: self.recommendation.clone(),
            amount,
            ask,
        }
    }

    /// The checks keep the incumbent's order.
    fn ask(
        &self,
        held: &Stream,
        newest: bool,
        amount: Option<&str>,
        request: &Request,
    ) -> Result<Ask, End> {
        let refused = |words| move || End::refused(words);
        let own = &held.recommendation;
        let priced = amount.zip(own.text("marketCurrency"));
        let (amount, currency) = priced.ok_or_else(refused(UNPRICED))?;
        let command = if self.action == CREATE {
            let item = own.text("inventoryItemId").filter(|item| !item.is_empty());
            let item = item.ok_or_else(refused(NO_ITEM))?;
            let cap = own.quantity_cap().filter(|cap| *cap != 0);
            Command::Create(Creation {
                listing: listing_id(&self.recommendation, held.applied),
                item: item.into(),
                amount: amount.into(),
                currency: currency.into(),
                cap: cap.ok_or_else(refused(NO_CAP))?,
            })
        } else {
            let listing = self.listing().ok_or_else(refused(NO_LISTING))?;
            if !newest {
                return Err(End::refused(NEWER));
            }
            if !self.priced {
                return Err(End::refused(NO_CURRENCY));
            }
            Command::Price(Price {
                listing: listing.into(),
                amount: amount.into(),
                currency: currency.into(),
            })
        };
        let shown = request.approved.get(&self.recommendation);
        Ok(Ask {
            against: own.current_price(),
            approval: approval(shown, amount, currency),
            command,
        })
    }
}

/// The listing's price in the approved price a seller was `shown`, or why the
/// recommended one is not the one the seller agreed to.
fn approval(
    shown: Option<&Value>,
    amount: &str,
    currency: &str,
) -> Result<Option<f64>, &'static str> {
    let shown = shown.ok_or(NOT_SHOWN)?;
    let same = number(&shown["priceAmount"]) == number(&json!(amount))
        && shown["priceCurrencyCode"] == currency;
    if !same {
        return Err(CHANGED);
    }
    Ok(number(&shown["currentPriceAmount"]))
}
