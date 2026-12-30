//! `refreshRecommendations` over the rows it reads: what each of a seller's
//! listings and unlisted items is recommended.
use crate::recommendation::{Proposal, Stream, cents, stream};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// A row that is not one of its statement's.
#[derive(Debug, PartialEq, Eq)]
pub struct Unread;

/// An amount and the currency it is in. The incumbent reads the two apart, and
/// takes one without the other for a price it cannot use.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Money {
    pub amount: Option<String>,
    pub currency: Option<String>,
}

impl Money {
    fn whole(&self) -> bool {
        self.amount.is_some() == self.currency.is_some()
    }

    /// `moneyNumber` of a numeric column's text.
    fn number(&self) -> Option<f64> {
        let value: f64 = self.amount.as_deref()?.parse().ok()?;
        value.is_finite().then(|| cents(value))
    }
}

/// `RefreshCandidate`: a listing whose price may change, or stock that is not
/// listed yet.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Candidate {
    pub action: String,
    pub seller: String,
    pub catalog_item: String,
    pub listing: Option<String>,
    pub inventory_item: Option<String>,
    pub current: Money,
    /// The listing's version its price was read at. None or 0: not known.
    pub current_version: Option<i64>,
    pub quantity_cap: Option<i64>,
    /// None once it is no longer fresh.
    pub estimate: Money,
    pub competitor: Money,
    pub offer: Money,
}

/// What the refresh does with a candidate.
#[derive(Debug, Clone, PartialEq)]
pub enum Step {
    /// Nothing to go by, or prices in currencies that do not agree.
    Unpriced,
    /// It is listed at the recommended price already.
    Priced,
    Propose(Box<Proposal>),
}

impl Step {
    /// The stream it proposes on.
    pub fn stream(&self) -> Option<String> {
        match self {
            Self::Propose(proposal) => Some(stream(&proposal.recommendation)),
            Self::Unpriced | Self::Priced => None,
        }
    }

    /// What the job says once it is done.
    pub fn message(&self) -> &'static str {
        match self {
            Self::Propose(_) => "Proposed recommendation.",
            Self::Unpriced | Self::Priced => "Checked recommendation candidate.",
        }
    }

    /// Whether its stream already says what it would propose, observed at `since`
    /// or later.
    fn done(&self, streams: &HashMap<String, Stream>, now: &str, since: i64) -> bool {
        let Self::Propose(proposal) = self else {
            return true;
        };
        let Some(held) = streams.get(&stream(&proposal.recommendation)) else {
            return false;
        };
        match held.recommendation.propose(proposal, now) {
            Ok(None) => true,
            Ok(Some((_, data))) => held.recommendation.proposed(&data, since),
            Err(_) => false,
        }
    }
}

/// How far a refresh has come.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Counts {
    pub completed: usize,
    proposed: usize,
    unpriced: usize,
}

impl Counts {
    pub fn add(&mut self, step: &Step) {
        self.completed += 1;
        match step {
            Step::Unpriced => self.unpriced += 1,
            Step::Priced => {}
            Step::Propose(_) => self.proposed += 1,
        }
    }

    pub fn result(&self) -> Value {
        json!({ "proposedCount": self.proposed, "noRecommendationCount": self.unpriced })
    }
}

/// What a refresh that was cut short has left to do, and what it has done, from
/// the streams of all it was to do. A proposal made at `since` or later counts as
/// its own.
pub fn left(
    steps: Vec<Step>,
    streams: &HashMap<String, Stream>,
    now: &str,
    since: i64,
) -> (Vec<Step>, Counts) {
    let mut counts = Counts::default();
    let (done, left): (Vec<_>, _) = steps
        .into_iter()
        .partition(|step| step.done(streams, now, since));
    done.iter().for_each(|step| counts.add(step));
    (left, counts)
}

impl Candidate {
    /// A row of a seller's active and draft listings, read at `now`.
    pub fn listed(row: &Map<String, Value>, now: &str) -> Result<Option<Self>, Unread> {
        let row = Row { row, now };
        Ok(Some(Self {
            action: row.named("action_type")?,
            listing: Some(row.named("listing_id")?),
            inventory_item: row.text("inventory_item_id")?,
            current: row.money("current_price")?,
            current_version: Some(row.count("current_price_source_version")?),
            quantity_cap: Some(row.count("quantity_cap")?),
            ..row.candidate()?
        }))
    }

    /// A row of a seller's stock, read at `now`. None when all of it is held or
    /// listed.
    pub fn unlisted(row: &Map<String, Value>, now: &str) -> Result<Option<Self>, Unread> {
        let row = Row { row, now };
        let available = row.count("available_quantity")?;
        if available <= 0 {
            return Ok(None);
        }
        Ok(Some(Self {
            action: "draft-listing-create".into(),
            inventory_item: Some(row.named("inventory_item_id")?),
            quantity_cap: Some(available),
            ..row.candidate()?
        }))
    }

    pub fn step(&self) -> Step {
        let Some(price) = self.recommended() else {
            return Step::Unpriced;
        };
        let current_price = self.current.number();
        if current_price == Some(price.list) {
            return Step::Priced;
        }
        Step::Propose(Box::new(Proposal {
            recommendation: self.recommendation(),
            catalog_item: self.catalog_item.clone(),
            seller: self.seller.clone(),
            action: self.action.clone(),
            listing: self.listing.clone(),
            inventory_item: self.inventory_item.clone(),
            market_price: price.market,
            currency: price.currency.into(),
            signal: price.signal,
            current_price,
            list: price.list,
            reason: price.reason,
            quantity_cap: self.quantity_cap,
        }))
    }

    /// `recommendationIdFor`: one for each listing or item and action, whatever
    /// the price.
    fn recommendation(&self) -> String {
        let target = if self.action == "draft-listing-create" {
            &self.inventory_item
        } else {
            &self.listing
        };
        let target = target.as_ref().unwrap_or(&self.catalog_item);
        let parts = [&self.seller, &self.action, target].map(|part| id_part(part));
        format!("rec_{}", parts.join("_"))
    }

    /// `recommendedAmount`: a cent below a fresh estimate or else the cheapest
    /// competitor, or else the highest offer itself.
    fn recommended(&self) -> Option<Price<'_>> {
        let anchors = [&self.estimate, &self.competitor, &self.offer];
        let listed = self.current.amount.is_some();
        let currency = if listed {
            self.current.currency.as_deref()
        } else {
            anchors.iter().find_map(|anchor| anchor.currency.as_deref())
        };
        let code = |code: &str| code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase());
        if !self.current.whole()
            || currency.is_some_and(|currency| !code(currency))
            || listed && (currency.is_none() || self.current_version.unwrap_or(0) == 0)
            || anchors.iter().any(|anchor| {
                !anchor.whole() || anchor.amount.is_some() && anchor.currency.as_deref() != currency
            })
        {
            return None;
        }
        let currency = currency?;
        let price = |market, signal, list: f64, reason| Price {
            market,
            signal,
            list,
            reason,
            currency,
        };
        let below = |anchor: f64| cents(anchor - 0.01).max(0.01);
        if let Some(estimate) = self.estimate.number() {
            let reason = "Priced one cent below the fresh Market Price estimate.";
            return Some(price(estimate, "market-estimate", below(estimate), reason));
        }
        if let Some(competitor) = self.competitor.number() {
            let reason = "Priced one cent below the lowest competing active listing.";
            return Some(price(competitor, "competition", below(competitor), reason));
        }
        let offer = self.offer.number()?;
        let reason = "Matched to the highest submitted buyer offer.";
        Some(price(offer, "offer", offer, reason))
    }
}

struct Price<'a> {
    market: f64,
    signal: &'static str,
    currency: &'a str,
    list: f64,
    reason: &'static str,
}

/// `safeIdPart`.
fn id_part(value: &str) -> String {
    let lower = value.to_lowercase();
    let kept = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit();
    let parts: Vec<_> = lower
        .split(|c| !kept(c))
        .filter(|part| !part.is_empty())
        .collect();
    parts.join("_")
}

/// A row as node-postgres renders it, and the time it is read at.
struct Row<'a> {
    row: &'a Map<String, Value>,
    now: &'a str,
}

impl Row<'_> {
    fn text(&self, column: &str) -> Result<Option<String>, Unread> {
        match self.row.get(column) {
            Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => Ok(Some(text.clone())),
            _ => Err(Unread),
        }
    }

    fn named(&self, column: &str) -> Result<String, Unread> {
        self.text(column)?.ok_or(Unread)
    }

    fn count(&self, column: &str) -> Result<i64, Unread> {
        let value = self.row.get(column).and_then(Value::as_i64);
        value.ok_or(Unread)
    }

    fn money(&self, of: &str) -> Result<Money, Unread> {
        Ok(Money {
            amount: self.text(&format!("{of}_amount"))?,
            currency: self.text(&format!("{of}_currency_code"))?,
        })
    }

    /// What both statements read.
    fn candidate(&self) -> Result<Candidate, Unread> {
        // Both are ISO times in UTC to the millisecond, so their texts compare as
        // they do.
        let fresh = self.text("market_estimate_fresh_until")?;
        let fresh = fresh.is_some_and(|until| until.as_str() >= self.now);
        let estimate = self.money("market_estimate")?;
        Ok(Candidate {
            seller: self.named("seller_account_id")?,
            catalog_item: self.named("catalog_catalog_item_id")?,
            estimate: if fresh { estimate } else { Money::default() },
            competitor: self.money("competitor_price")?,
            offer: self.money("offer_price")?,
            ..Candidate::default()
        })
    }
}
