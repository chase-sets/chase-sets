//! What stands between a cart and its checkout: `readiness.ts` of the cart. Which lines can be bought
//! and from whom, what would be cheaper, and a hash of all that a checkout can be held to later.

use chase_sets_api_mounts::{Failed, coerce, money, rows::unread};
use chase_sets_projection_runner::js;
use icu_collator::{Collator, CollatorBorrowed, options::CollatorOptions};
use icu_locale_core::locale;
use serde_json::{Map, Value, json};
use std::{cmp::Ordering, collections::BTreeSet, sync::LazyLock};

static COLLATOR: LazyLock<CollatorBorrowed<'static>> = LazyLock::new(|| {
    Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .expect("the collation of en-US is compiled in")
});

/// `localeCompare`
pub(crate) fn collated(left: &str, right: &str) -> Ordering {
    COLLATOR.compare(left, right)
}

/// `CartReadinessSellerOption`, of which the read has dropped every one without a currency, a stream
/// version or stock.
#[derive(Clone, Debug)]
pub struct Listing<'a> {
    pub id: &'a str,
    pub seller: Option<&'a str>,
    pub seller_name: Option<&'a str>,
    pub amount: &'a str,
    /// `moneyValue` of the amount.
    pub price: Option<f64>,
    pub currency: &'a str,
    pub version: i64,
    pub available: i64,
    /// What it measures when it ships, or null.
    pub measure: &'a Value,
}

impl Listing<'_> {
    /// `optionHasPricedAvailability`
    fn is_priced(&self) -> bool {
        self.available > 0 && self.price.is_some()
    }

    fn has_measure(&self) -> bool {
        !self.measure.is_null()
    }

    /// `optionHasAvailablePricedQuantity`
    fn has(&self, quantity: i64) -> bool {
        self.available >= quantity && self.is_priced()
    }

    /// `optionCanFulfill`
    fn can_fulfill(&self, quantity: i64) -> bool {
        self.has(quantity) && self.has_measure()
    }

    fn fact(&self) -> Value {
        json!({
            "listingId": self.id,
            "sellerAccountId": self.seller,
            "sellerDisplayName": self.seller_name,
            "priceAmount": self.amount,
            "priceCurrencyCode": self.currency,
            "listingStreamVersion": self.version,
            "availableQuantity": self.available,
            "productMeasureSnapshot": self.measure,
        })
    }
}

/// `moneyValue`
pub fn price(amount: &str) -> Option<f64> {
    let price = coerce::number_of(amount);
    (price.is_finite() && price >= 0.0).then_some(price)
}

/// `CartReadinessLine`
#[derive(Clone, Debug)]
pub struct Line<'a> {
    pub id: &'a str,
    pub item: &'a str,
    pub product: &'a str,
    pub title: &'a str,
    pub subtitle: &'a Value,
    pub options: &'a [Value],
    pub summary: &'a Value,
    pub quantity: i64,
    pub mode: &'a str,
    pub locked: Option<&'a str>,
    pub preference: &'a Value,
    pub availability: &'a str,
    /// The Listing its buyer chose, as it was then.
    pub chosen: Chosen<'a>,
    pub listings: Vec<Listing<'a>>,
}

#[derive(Clone, Copy, Debug)]
pub struct Chosen<'a> {
    pub id: Option<&'a str>,
    pub amount: Option<&'a str>,
    pub currency: Option<&'a str>,
    pub version: Option<i64>,
}

const LOCKED: &str = "locked-listing";
const AVAILABLE: &str = "available";

const READY: &str = "ready";
const UNASSIGNED: &str = "unassigned-fulfillment";
const UNMEASURED: &str = "shipping-measure-missing";
const MISMATCHED: &str = "currency-mismatch";
const CHANGED: &str = "changed";
const WAITING: &str = "waiting-for-supply";

impl<'a> Line<'a> {
    pub fn is_locked(&self) -> bool {
        self.mode == LOCKED
    }

    /// The Listing it is locked to, where it is.
    fn lock(&self) -> Option<&'a str> {
        self.locked.filter(|id| !id.is_empty())
    }

    fn listing(&self, id: &str) -> Option<&Listing<'a>> {
        self.listings.iter().find(|listing| listing.id == id)
    }

    /// `selectedCartReadinessListing`
    fn selected(&self) -> Option<&Listing<'a>> {
        self.listing(self.lock()?)
    }

    /// `lowestCartReadinessListing`
    pub fn lowest(&self) -> Option<&Listing<'a>> {
        let able = || {
            let listings = self.listings.iter();
            listings.filter(|listing| listing.can_fulfill(self.quantity))
        };
        let currency = able().next()?.currency;
        if able().any(|listing| listing.currency != currency) {
            return None;
        }
        able().min_by(|left, right| {
            let prices = left.price.partial_cmp(&right.price);
            let prices = prices.unwrap_or(Ordering::Equal);
            prices.then_with(|| collated(left.id, right.id))
        })
    }

    /// The one it is bought from as it stands.
    fn bought(&self) -> Option<&Listing<'a>> {
        if self.is_locked() {
            self.selected()
        } else {
            self.lowest()
        }
    }

    /// `lineHasMissingShippingMeasure`
    fn is_unmeasured(&self) -> bool {
        let lacks = |listing: &Listing<'_>| listing.has(self.quantity) && !listing.has_measure();
        if self.availability != AVAILABLE {
            return false;
        }
        if self.is_locked() {
            return self.selected().is_some_and(lacks);
        }
        let mut listings = self.listings.iter();
        !listings.any(|listing| listing.can_fulfill(self.quantity))
            && self.listings.iter().any(lacks)
    }

    /// `cartReadinessLineHasFulfillment`
    fn has_fulfillment(&self) -> bool {
        self.availability == AVAILABLE
            && self
                .bought()
                .is_some_and(|listing| listing.can_fulfill(self.quantity))
    }

    /// `lineReason`
    fn reason(&self) -> &'static str {
        match self.availability {
            "unavailable" => return "unavailable",
            WAITING => return WAITING,
            CHANGED => return CHANGED,
            _ => {}
        }
        if self.is_locked() && self.lock().is_some() {
            if self.listings.is_empty() {
                return WAITING;
            }
            if self.selected().is_none() {
                return CHANGED;
            }
        }
        if self.is_unmeasured() {
            UNMEASURED
        } else if self.has_fulfillment() {
            READY
        } else {
            UNASSIGNED
        }
    }

    /// `selectedMoneyForReadiness`: the price of one, in cents, and its currency.
    fn money(&self, proposal: Option<&Proposal<'_, 'a>>) -> Option<(i64, &'a str)> {
        let selected = match proposal {
            Some(proposal) if proposal.line.id == self.id => Some(proposal.proposed),
            _ => self.bought(),
        };
        let (amount, currency) = match selected {
            Some(listing) => (listing.amount, listing.currency),
            None => {
                let chosen = &self.chosen;
                let is_chosen =
                    self.is_locked() && self.lock().is_some() && chosen.id == self.locked;
                let currency = chosen.currency.filter(|code| is_currency(code));
                chosen.version.filter(|version| *version > 0)?;
                (chosen.amount.filter(|_| is_chosen)?, currency?)
            }
        };
        let cents = money::cents(js::trim(amount)).filter(|cents| *cents >= 0)?;
        Some((cents, currency))
    }

    fn total(&self, cents: i64) -> Result<i64, Failed> {
        let total = cents.checked_mul(self.quantity).and_then(money::within);
        total.ok_or_else(unread)
    }
}

/// `/^[A-Z]{3}$/`
pub fn is_currency(code: &str) -> bool {
    code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase())
}

/// What a buyer has decided about its lines: `CartReadinessDecisionInput`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Decisions {
    /// Lines left out, each with what becomes of it. The last word on a line counts.
    left_out: Vec<(String, &'static str)>,
    optimization: Option<Optimization>,
}

#[derive(Clone, Debug, PartialEq)]
struct Optimization {
    decision: &'static str,
    line: String,
    listing: String,
}

const HASH: &str = "cr_";
const ACCEPTED: &str = "accepted";
const DECLINED: &str = "declined";
const NONE: &str = "none";

/// The first of two names that says anything.
pub(crate) fn either<'a>(
    fields: &'a Map<String, Value>,
    name: &str,
    other: &str,
) -> Option<&'a Value> {
    let said = |name: &str| fields.get(name).filter(|value| !value.is_null());
    said(name).or_else(|| said(other))
}

/// `stringValue`, where an empty text is none.
pub(crate) fn word(value: Option<&Value>) -> Option<&str> {
    let word = js::trim(value?.as_str()?);
    (!word.is_empty()).then_some(word)
}

impl Decisions {
    /// `parseCartReadinessDecisionInput`: what is not a decision is left aside.
    pub fn told(body: Option<&Value>) -> Self {
        let Some(body) = body.and_then(Value::as_object) else {
            return Self::default();
        };
        let known = |said: Option<&Value>, words: [&'static str; 2]| {
            let said = word(said)?;
            words.into_iter().find(|word| *word == said)
        };
        let outcomes = either(body, "lineOutcomes", "line_outcomes").and_then(Value::as_array);
        let left_out = outcomes.into_iter().flatten().filter_map(|entry| {
            let entry = entry.as_object()?;
            let outcome = known(entry.get("outcome"), ["removed", "save-for-later"])?;
            Some((
                word(either(entry, "lineId", "line_id"))?.to_owned(),
                outcome,
            ))
        });
        let optimization = || {
            let said = body.get("optimization")?.as_object()?;
            Some(Optimization {
                decision: known(said.get("decision"), [ACCEPTED, DECLINED])?,
                line: word(either(said, "lineId", "line_id"))?.to_owned(),
                listing: word(either(said, "listingId", "listing_id"))?.to_owned(),
            })
        };
        Self {
            left_out: left_out.collect(),
            optimization: optimization(),
        }
    }

    /// `cartReadinessDecisionsFromSnapshot`: what was decided when a cart was judged before.
    pub fn kept(snapshot: &Value) -> Result<Self, Failed> {
        let said = |of: &Value, name: &str| of.get(name).and_then(Value::as_str).map(str::to_owned);
        let outcomes = snapshot.get("lineOutcomes").and_then(Value::as_array);
        let left_out = outcomes.ok_or_else(unread)?.iter().filter_map(|one| {
            let outcome = said(one, "outcome")?;
            let outcome = ["removed", "save-for-later"]
                .into_iter()
                .find(|word| outcome == *word);
            Some((said(one, "lineId")?, outcome?))
        });
        let optimization = snapshot.get("optimization").ok_or_else(unread)?;
        let named = |name: &str| said(optimization, name).filter(|id| !id.is_empty());
        let optimization = || {
            let decision = said(optimization, "decision")?;
            Some(Optimization {
                decision: [ACCEPTED, DECLINED]
                    .into_iter()
                    .find(|word| decision == *word)?,
                line: named("proposedLineId")?,
                listing: named("proposedListingId")?,
            })
        };
        Ok(Self {
            left_out: left_out.collect(),
            optimization: optimization(),
        })
    }

    /// `CartReadinessDecisionInput`, as the hash of what a caller asked for has it.
    pub fn json(&self) -> Value {
        let outcomes = self.left_out.iter();
        let outcomes =
            outcomes.map(|(line, outcome)| json!({ "lineId": line, "outcome": outcome }));
        let optimization = self.optimization.as_ref().map(|said| {
            json!({ "decision": said.decision, "lineId": said.line, "listingId": said.listing })
        });
        json!({ "lineOutcomes": outcomes.collect::<Value>(), "optimization": optimization })
    }

    fn of(&self, line: &str) -> Option<&'static str> {
        let mut said = self.left_out.iter().rev();
        said.find(|(id, _)| id == line).map(|(_, outcome)| *outcome)
    }
}

/// A line that is locked to one Listing while another costs less.
struct Proposal<'l, 'a> {
    line: &'l Line<'a>,
    current: &'l Listing<'a>,
    proposed: &'l Listing<'a>,
    savings: f64,
}

/// `findOptimizationProposal`: the one that saves most, and of equals the first.
fn proposal<'l, 'a>(lines: &[&'l Line<'a>]) -> Option<Proposal<'l, 'a>> {
    let mut best: Option<Proposal<'l, 'a>> = None;
    for line in lines {
        if line.availability != AVAILABLE || !line.is_locked() {
            continue;
        }
        let (Some(current), Some(proposed)) = (line.selected(), line.lowest()) else {
            continue;
        };
        let (Some(now), Some(then)) = (current.price, proposed.price) else {
            continue;
        };
        if current.id == proposed.id || current.currency != proposed.currency {
            continue;
        }
        let savings = (now - then) * line.quantity as f64;
        if savings > 0.0 && best.as_ref().is_none_or(|best| savings > best.savings) {
            best = Some(Proposal {
                line,
                current,
                proposed,
                savings,
            });
        }
    }
    best
}

/// An account's cart together with the one its browser had before: `CartReadinessUnionSource`.
#[derive(Clone, Copy, Debug)]
pub struct Union<'a> {
    pub account: &'a str,
    pub presented: &'a str,
}

struct Outcome<'a> {
    line: &'a str,
    outcome: &'static str,
    reason: &'static str,
}

const CHECKOUT: &str = "checkout";

impl Outcome<'_> {
    fn is_bought(&self) -> bool {
        self.outcome == CHECKOUT && self.reason == READY
    }

    fn json(&self) -> Value {
        json!({ "lineId": self.line, "outcome": self.outcome, "reason": self.reason })
    }
}

/// `CartReadinessSnapshot` as a caller is told of it, and what is counted of one.
#[derive(Debug)]
pub struct Snapshot {
    pub body: Value,
    pub status: &'static str,
    pub decision: &'static str,
    pub has_unassigned: bool,
    pub has_groups: bool,
    pub included: Vec<String>,
    pub unresolved: usize,
    /// What would be cheaper, also where a caller is not told because its buyer has decided nothing.
    pub cheaper: Value,
}

impl Snapshot {
    /// `CartReadinessSnapshot` as a session keeps it.
    pub fn whole(&self) -> Value {
        let mut whole = self.body.clone();
        whole["optimization"] = self.cheaper.clone();
        whole
    }

    /// The Listing its buyer accepted for a line in place of the one it was locked to.
    pub fn accepted(&self, line: &str) -> Option<&str> {
        let is_it = self.decision == ACCEPTED && self.cheaper["proposedLineId"] == line;
        self.cheaper["proposedListingId"].as_str().filter(|_| is_it)
    }
}

/// `createCartReadinessSnapshot`, and `publicCartSnapshot` of it.
pub fn snapshot(
    lines: &[Line<'_>],
    decisions: &Decisions,
    union: Option<Union<'_>>,
) -> Result<Snapshot, Failed> {
    let mut sorted: Vec<&Line<'_>> = lines.iter().collect();
    sorted.sort_by(|left, right| collated(left.id, right.id));
    let proposal = proposal(&sorted);
    let optimization = decisions.optimization.as_ref().zip(proposal.as_ref());
    let decision = optimization.map_or(NONE, |(said, _)| said.decision);
    let accepted = optimization
        .filter(|(said, proposal)| {
            said.decision == ACCEPTED
                && said.line == proposal.line.id
                && said.listing == proposal.proposed.id
        })
        .map(|(_, proposal)| proposal);
    let mut outcomes: Vec<Outcome<'_>> = sorted
        .iter()
        .map(|line| Outcome {
            line: line.id,
            outcome: decisions.of(line.id).unwrap_or(CHECKOUT),
            reason: line.reason(),
        })
        .collect();
    let has_mismatch = judge_currencies(&sorted, &mut outcomes, accepted, decisions);

    let mut included: Vec<String> = outcomes
        .iter()
        .filter(|outcome| outcome.is_bought())
        .map(|outcome| outcome.line.to_owned())
        .collect();
    js::sort(&mut included);
    let to_buy = outcomes.iter().filter(|one| one.outcome == CHECKOUT);
    let unresolved: Vec<&str> = to_buy
        .filter(|outcome| outcome.reason != READY)
        .map(|outcome| outcome.line)
        .collect();
    let is_unassigned =
        |outcome: &Outcome<'_>| outcome.outcome == CHECKOUT && outcome.reason == UNASSIGNED;
    let has_candidate = sorted.iter().zip(&outcomes).any(|(line, outcome)| {
        let mut listings = line.listings.iter();
        !line.is_locked()
            && is_unassigned(outcome)
            && listings.any(|listing| listing.is_priced() && listing.has_measure())
    });
    let status = if has_mismatch || has_candidate {
        "needs-resolution"
    } else if included.is_empty() {
        "blocked"
    } else if unresolved.is_empty() {
        READY
    } else {
        "needs-resolution"
    };
    let revision = match union {
        Some(union) => union_revision(&sorted, union)?,
        None => revision(&sorted),
    };
    let groups = if status == READY {
        groups(&sorted, &included, accepted)
    } else {
        Vec::new()
    };
    let told: Vec<Value> = outcomes.iter().map(Outcome::json).collect();
    let proposed = proposal.as_ref().map(|proposal| proposal.proposed.id);
    let id = hashed(
        HASH,
        &json!({
            "sourceRevision": revision,
            "includedLineIds": included,
            "lineOutcomes": told,
            "optimizationDecision": decision,
            "proposedListingId": proposed,
            "fulfillmentGroups": groups,
        }),
    );
    // A buyer who has decided nothing is not told what would be cheaper.
    let optimization = |proposal: Option<&Proposal<'_, '_>>| {
        json!({
            "available": false,
            "decision": decision,
            "proposedLineId": proposal.map(|proposal| proposal.line.id),
            "proposedListingId": proposal.map(|proposal| proposal.proposed.id),
            "currentListingId": proposal.map(|proposal| proposal.current.id),
            "savingsAmount": null,
            "currency": proposal.map(|proposal| proposal.current.currency),
        })
    };
    let offered = proposal.as_ref().filter(|_| decision != NONE);
    let mut facts = vec![match status {
        READY => "Ready for checkout.",
        "blocked" => "No cart items are ready for checkout.",
        _ => "Some cart items need attention before checkout.",
    }];
    if has_mismatch {
        facts.push("Cart items use different currencies.");
    }
    // As soon as a buyer accepts anything, the line there is a proposal for is told by it.
    let shown = proposal.as_ref().filter(|_| decision == ACCEPTED);
    let mut presented = Vec::with_capacity(sorted.len());
    for (line, outcome) in sorted.iter().zip(&outcomes) {
        presented.push(presentation(line, outcome.reason, shown)?);
    }
    let count: i64 = sorted.iter().map(|line| line.quantity).sum();
    let has_groups = !groups.is_empty();
    Ok(Snapshot {
        body: json!({
            "schemaVersion": CONTRACT,
            "source": "cart",
            "sourceRevision": revision,
            "snapshotId": id,
            "status": status,
            "lineCount": count,
            "includedLineIds": included,
            "unresolvedLineIds": unresolved,
            "lineOutcomes": told,
            "optimization": optimization(offered),
            "fulfillmentGroups": groups,
            "customerSafeFacts": facts,
            "linePresentations": presented,
        }),
        status,
        decision,
        has_unassigned: outcomes.iter().any(is_unassigned),
        has_groups,
        unresolved: unresolved.len(),
        included,
        cheaper: optimization(proposal.as_ref()),
    })
}

pub const CONTRACT: &str = "checkout.cart-readiness.v1";

/// What is bought together has one currency. A line whose Listing cannot be told, or that is in
/// another currency than its neighbours, is not ready after all. True when the currencies differ.
fn judge_currencies(
    lines: &[&Line<'_>],
    outcomes: &mut [Outcome<'_>],
    accepted: Option<&Proposal<'_, '_>>,
    decisions: &Decisions,
) -> bool {
    let is_first_choice = |line: &Line<'_>| {
        accepted
            .is_some_and(|proposal| proposal.line.id == line.id && decisions.of(line.id).is_none())
    };
    let mut currencies = BTreeSet::new();
    let mut priced = Vec::new();
    for (at, line) in lines.iter().enumerate() {
        if !(outcomes[at].is_bought() || is_first_choice(line)) {
            continue;
        }
        let bought = bought(line, accepted);
        match bought.filter(|listing| listing.can_fulfill(line.quantity)) {
            Some(listing) => {
                currencies.insert(listing.currency);
                priced.push(at);
            }
            None => outcomes[at].reason = UNASSIGNED,
        }
    }
    let has_mismatch = currencies.len() > 1;
    if has_mismatch {
        for at in priced {
            outcomes[at].reason = MISMATCHED;
        }
    }
    has_mismatch
}

/// `selectedListingForCheckout`
fn bought<'l, 'a>(
    line: &'l Line<'a>,
    accepted: Option<&Proposal<'l, 'a>>,
) -> Option<&'l Listing<'a>> {
    match accepted {
        Some(proposal) if proposal.line.id == line.id => Some(proposal.proposed),
        _ => line.bought(),
    }
}

/// `buildFulfillmentGroups`: what each seller sends, or nothing when a line has no seller.
fn groups(
    lines: &[&Line<'_>],
    included: &[String],
    accepted: Option<&Proposal<'_, '_>>,
) -> Vec<Value> {
    struct Group<'a> {
        seller: Option<&'a str>,
        name: Option<&'a str>,
        /// The Listing, where nobody knows whose it is.
        alone: Option<&'a str>,
        lines: Vec<String>,
        listings: Vec<String>,
        count: i64,
    }
    let mut groups: Vec<Group<'_>> = Vec::new();
    for line in lines {
        if !included.iter().any(|id| id == line.id) {
            continue;
        }
        let listing = bought(line, accepted);
        let Some(listing) = listing.filter(|listing| listing.can_fulfill(line.quantity)) else {
            return Vec::new();
        };
        let alone = listing.seller.is_none().then_some(listing.id);
        let known = groups
            .iter()
            .position(|group| group.seller == listing.seller && group.alone == alone);
        let at = known.unwrap_or_else(|| {
            groups.push(Group {
                seller: listing.seller,
                name: listing.seller_name,
                alone,
                lines: Vec::new(),
                listings: Vec::new(),
                count: 0,
            });
            groups.len() - 1
        });
        let group = &mut groups[at];
        group.lines.push(line.id.to_owned());
        if !group.listings.iter().any(|id| id == listing.id) {
            group.listings.push(listing.id.to_owned());
        }
        group.count += line.quantity;
    }
    let mut told: Vec<(String, Value)> = groups
        .into_iter()
        .map(|mut group| {
            js::sort(&mut group.lines);
            js::sort(&mut group.listings);
            let id = hashed(
                HASH,
                &json!({
                    "lineIds": group.lines,
                    "listingIds": group.listings,
                    "sellerAccountId": group.seller,
                }),
            );
            let id = id.replacen("cr_", "cfg_", 1);
            let reference = format!("CSG-{}", id["cfg_".len()..].to_ascii_uppercase());
            let told = json!({
                "groupId": id,
                "lineIds": group.lines,
                "listingIds": group.listings,
                "sellerAccountId": group.seller,
                "sellerDisplayName": group.name,
                "itemCount": group.count,
                "packageCount": 1,
                "deliveryPromise": null,
                "shippingAmount": null,
                "supportReference": reference,
                "downstreamReferenceStatus": "not-started",
            });
            (id, told)
        })
        .collect();
    told.sort_by(|(left, _), (right, _)| collated(left, right));
    told.into_iter().map(|(_, group)| group).collect()
}

/// `linePresentationForReadiness`
fn presentation(
    line: &Line<'_>,
    reason: &str,
    proposal: Option<&Proposal<'_, '_>>,
) -> Result<Value, Failed> {
    let listing = match proposal {
        Some(proposal) if proposal.line.id == line.id => Some(proposal.proposed.id),
        _ if line.is_locked() => line.locked,
        _ => line.lowest().map(|listing| listing.id),
    };
    let price = match line.money(proposal) {
        Some((cents, currency)) => json!({
            "state": if line.is_locked() { "exact" } else { "indicative" },
            "amount": money::amount(line.total(cents)?),
            "currency": currency,
        }),
        None => Value::Null,
    };
    Ok(json!({
        "lineId": line.id,
        "reason": reason,
        "fulfillmentAvailable": line.has_fulfillment(),
        "listingId": listing,
        "price": price,
    }))
}

/// `legacySourceRevisionFor`. When a line was changed is a `Date` there, which has no fields of its
/// own, so it counts for nothing.
fn revision(lines: &[&Line<'_>]) -> String {
    let facts: Vec<Value> = lines
        .iter()
        .map(|line| {
            json!({
                "lineId": line.id,
                "productId": line.product,
                "quantity": line.quantity,
                "fulfillmentMode": line.mode,
                "lockedListingId": line.locked,
                "sellerPreferenceId": line.preference,
                "availabilityState": line.availability,
                "sellerOptions": line.listings.iter().map(Listing::fact).collect::<Vec<_>>(),
                "updatedAt": {},
            })
        })
        .collect();
    hashed(HASH, &facts.into())
}

/// `unionSourceRevisionFor`
fn union_revision(lines: &[&Line<'_>], union: Union<'_>) -> Result<String, Failed> {
    let facts: Result<Vec<Value>, Failed> = lines
        .iter()
        .map(|line| {
            let mut listings: Vec<&Listing<'_>> = line.listings.iter().collect();
            listings.sort_by(|left, right| collated(left.id, right.id));
            // Only options with both names can be put in an order.
            let chosen = line.options.iter().map(|option| {
                let name = |name: &str| option[name].as_str();
                name("dimensionId").zip(name("optionId"))
            });
            let mut options: Vec<(&str, &str)> =
                chosen.collect::<Option<_>>().ok_or_else(unread)?;
            options.sort_by(|left, right| {
                collated(left.0, right.0).then_with(|| collated(left.1, right.1))
            });
            let options: Vec<Value> = options
                .into_iter()
                .map(|(dimension, option)| json!({ "dimensionId": dimension, "optionId": option }))
                .collect();
            Ok(json!({
                "lineId": line.id,
                "catalogItemId": line.item,
                "productId": line.product,
                "itemTitle": line.title,
                "itemSubtitle": line.subtitle,
                "selectedOptions": options,
                "productSummary": line.summary,
                "quantity": line.quantity,
                "fulfillmentMode": line.mode,
                "lockedListingId": line.locked,
                "sellerPreferenceId": line.preference,
                "availabilityState": line.availability,
                "sellerOptions": listings.into_iter().map(Listing::fact).collect::<Vec<_>>(),
            }))
        })
        .collect();
    Ok(hashed(
        HASH,
        &json!({
            "accountId": js::trim(union.account),
            "presentedAnonymousCartId": js::trim(union.presented),
            "lines": facts?,
        }),
    ))
}

/// `stableHash`, under what says whose hash it is.
pub(crate) fn hashed(of: &str, value: &Value) -> String {
    let mut text = String::new();
    stable(value, &mut text);
    let hash = text.encode_utf16().fold(2_166_136_261_u32, |hash, unit| {
        (hash ^ u32::from(unit)).wrapping_mul(16_777_619)
    });
    format!("{of}{}", base_36(hash))
}

/// `stableStringify`: JSON whose keys are in the order of their collation.
pub(crate) fn stable(value: &Value, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (at, item) in items.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                stable(item, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let mut fields: Vec<(&String, &Value)> = fields.iter().collect();
            fields.sort_by(|(left, _), (right, _)| collated(left, right));
            out.push('{');
            for (at, (key, item)) in fields.into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                out.push_str(&Value::from(key.as_str()).to_string());
                out.push(':');
                stable(item, out);
            }
            out.push('}');
        }
        scalar => out.push_str(&js::stringify(scalar)),
    }
}

/// `toString(36)`
fn base_36(mut number: u32) -> String {
    let mut digits = Vec::new();
    loop {
        digits.extend(char::from_digit(number % 36, 36));
        number /= 36;
        if number == 0 {
            return digits.into_iter().rev().collect();
        }
    }
}

/// `createCartReadinessRead`: a cart whose buyer has decided nothing, has declined what would be cheaper, and
/// has accepted it where there is anything to accept.
pub struct Reading {
    pub loaded: Snapshot,
    pub declined: Snapshot,
    pub accepted: Option<Snapshot>,
}

impl Reading {
    pub fn of(lines: &[Line<'_>], union: Option<Union<'_>>) -> Result<Self, Failed> {
        let loaded = snapshot(lines, &Decisions::default(), union)?;
        let named = |name: &str| loaded.cheaper[name].as_str().map(str::to_owned);
        let cheaper = named("proposedLineId").zip(named("proposedListingId"));
        let decided = |decision| Decisions {
            left_out: Vec::new(),
            optimization: cheaper.clone().map(|(line, listing)| Optimization {
                decision,
                line,
                listing,
            }),
        };
        let accepted = cheaper.is_some().then(|| decided(ACCEPTED));
        let accepted = accepted.map(|accepted| snapshot(lines, &accepted, union));
        Ok(Self {
            declined: snapshot(lines, &decided(DECLINED), union)?,
            accepted: accepted.transpose()?,
            loaded,
        })
    }

    /// `publicCartReadiness` of a quote, which offers the cheaper Listing only for what it saves delivered.
    pub fn told(&self, lines: &[Line<'_>], savings: Option<&str>) -> Result<Value, Failed> {
        let mut told = told(lines, &self.loaded)?;
        let Some((amount, accepted)) = savings.zip(self.accepted.as_ref()) else {
            return Ok(told);
        };
        for (name, snapshot) in [
            ("loaded", &self.loaded),
            ("declined", &self.declined),
            ("accepted", accepted),
        ] {
            told[name] = snapshot.whole();
            told[name]["optimization"]["available"] = true.into();
            told[name]["optimization"]["savingsAmount"] = amount.into();
        }
        told["savings"] = json!({ "amount": amount, "currency": "USD" });
        Ok(told)
    }
}

/// `createCartReadinessRead`, and `publicCartReadiness` of it without a quote: what stands before a
/// buyer who has decided nothing. Declining what nobody has offered comes to the same.
pub fn read(lines: &[Line<'_>], union: Option<Union<'_>>) -> Result<Value, Failed> {
    told(lines, &snapshot(lines, &Decisions::default(), union)?)
}

fn told(lines: &[Line<'_>], snapshot: &Snapshot) -> Result<Value, Failed> {
    let listings: Map<String, Value> = lines
        .iter()
        .map(|line| {
            let listing = line.bought().map(|listing| listing.id);
            (line.id.to_owned(), listing.into())
        })
        .collect();
    let subtotal = subtotal(snapshot)?;
    Ok(json!({
        "loaded": snapshot.body,
        "declined": snapshot.body,
        "accepted": null,
        "lineListingIds": listings,
        "estimatedSubtotal": subtotal,
        "blockedLineCount": snapshot.unresolved,
        "savings": null,
    }))
}

/// `estimateCartReadinessSubtotal`, from what is shown of each line.
pub fn subtotal(snapshot: &Snapshot) -> Result<Value, Failed> {
    if snapshot.status != READY {
        return Ok(Value::Null);
    }
    let mut sum = 0;
    let mut currency = None;
    let lines = snapshot.body["linePresentations"].as_array();
    for line in lines.ok_or_else(unread)? {
        if !snapshot.included.iter().any(|id| line["lineId"] == **id) {
            continue;
        }
        let price = &line["price"];
        let price = price["amount"].as_str().zip(price["currency"].as_str());
        let Some((amount, code)) = price else {
            return Ok(Value::Null);
        };
        if currency.is_some_and(|known| known != code) {
            return Ok(Value::Null);
        }
        currency = Some(code);
        sum += money::cents(amount).ok_or_else(unread)?;
    }
    let Some(currency) = currency else {
        return Ok(Value::Null);
    };
    let sum = money::within(sum).ok_or_else(unread)?;
    Ok(json!({ "amount": money::amount(sum), "currency": currency }))
}

#[cfg(test)]
mod tests {
    use super::*;

    static MEASURE: LazyLock<Value> =
        LazyLock::new(|| json!({ "weightOunces": 1.50, "Zone": "a" }));

    fn listing(id: &'static str, amount: &'static str) -> Listing<'static> {
        Listing {
            id,
            seller: Some("acc_seller"),
            seller_name: Some("Seller"),
            amount,
            price: price(amount),
            currency: "USD",
            version: 2,
            available: 3,
            measure: &MEASURE,
        }
    }

    /// A line that is locked to a Listing, or to none.
    fn line(
        id: &'static str,
        locked: Option<&'static str>,
        listings: &[Listing<'static>],
    ) -> Line<'static> {
        Line {
            id,
            item: "cat_1",
            product: "prd_1",
            title: "Card",
            subtitle: &Value::Null,
            options: &[],
            summary: &Value::Null,
            quantity: 2,
            mode: if locked.is_some() { LOCKED } else { "optimize" },
            locked,
            preference: &Value::Null,
            availability: AVAILABLE,
            chosen: Chosen {
                id: locked,
                amount: Some("4.5"),
                currency: Some("USD"),
                version: Some(1),
            },
            listings: listings.to_vec(),
        }
    }

    fn judged(lines: &[Line<'_>], decisions: &Value) -> Snapshot {
        snapshot(lines, &Decisions::told(Some(decisions)), None).unwrap()
    }

    fn reasons(told: &Snapshot) -> Vec<&str> {
        let outcomes = told.body["lineOutcomes"].as_array().unwrap().iter();
        outcomes
            .map(|one| one["reason"].as_str().unwrap())
            .collect()
    }

    /// The hashes are those of the TypeScript for the same lines.
    #[test]
    fn a_hash_is_the_one_node_makes() {
        assert_eq!(base_36(0), "0");
        assert_eq!(base_36(u32::MAX), "1z141z3");
        for (value, hash) in [
            (json!([]), "cr_w7k42t"),
            (
                json!({ "b": 1.0, "a": "\u{1f409}", "B": [null, true], "a_b": {} }),
                "cr_ubjog2",
            ),
        ] {
            assert_eq!(hashed(HASH, &value), hash, "{value}");
        }
    }

    #[test]
    fn a_line_is_bought_from_the_cheapest_that_can_send_all_of_it() {
        let (near, far) = (listing("lst_b", "3.00"), listing("lst_a", "3.00"));
        let short = Listing {
            available: 1,
            ..listing("lst_c", "1.00")
        };
        let bare = Listing {
            measure: &Value::Null,
            ..listing("lst_d", "1.00")
        };
        let lowest = |listings: &[Listing<'static>]| {
            let line = line("cli_1", None, listings);
            line.lowest().map(|listing| listing.id.to_owned())
        };
        assert_eq!(
            lowest(&[near.clone(), far, short.clone(), bare.clone()]).as_deref(),
            Some("lst_a")
        );
        assert_eq!(lowest(&[short, bare.clone()]), None);
        let abroad = Listing {
            currency: "EUR",
            ..listing("lst_e", "9.00")
        };
        assert_eq!(lowest(&[near, abroad]), None);
        assert_eq!(line("cli_1", None, &[bare]).reason(), UNMEASURED);
    }

    #[test]
    fn a_line_says_why_it_cannot_be_bought() {
        let there = [listing("lst_1", "3.00")];
        for (locked, listings, reason) in [
            (Some("lst_1"), &there[..], READY),
            (Some("lst_2"), &there[..], CHANGED),
            (Some("lst_2"), &[], WAITING),
            (Some(""), &there[..], UNASSIGNED),
            (None, &[], UNASSIGNED),
        ] {
            assert_eq!(line("cli_1", locked, listings).reason(), reason);
        }
        // What it was chosen at is told while nothing is known of the Listing.
        let waits = line("cli_1", Some("lst_2"), &[]);
        assert_eq!(waits.money(None), Some((450, "USD")));
    }

    #[test]
    fn a_cheaper_listing_is_told_only_to_a_buyer_who_has_decided() {
        let lines = [line(
            "cli_1",
            Some("lst_1"),
            &[listing("lst_1", "3.00"), listing("lst_2", "2.00")],
        )];
        let choice = |decision: &str, listing: &str| json!({ "optimization": { "decision": decision, "lineId": "cli_1", "listingId": listing } });
        let price = |told: &Snapshot| told.body["linePresentations"][0]["price"]["amount"].clone();
        let undecided = judged(&lines, &json!({}));
        assert_eq!(
            undecided.body["optimization"]["proposedListingId"],
            json!(null)
        );
        assert_eq!(price(&undecided), "6.00");
        let declined = judged(&lines, &choice("declined", "lst_2"));
        assert_eq!(declined.body["optimization"]["proposedListingId"], "lst_2");
        assert_eq!(price(&declined), "6.00");
        let accepted = judged(&lines, &choice("accepted", "lst_2"));
        assert_eq!(price(&accepted), "4.00");
        assert_eq!(
            accepted.body["fulfillmentGroups"][0]["listingIds"],
            json!(["lst_2"])
        );
        // Another Listing than the one that was offered is told as accepted, and is not bought.
        let other = judged(&lines, &choice("accepted", "lst_9"));
        assert_eq!((other.decision, price(&other)), (ACCEPTED, json!("4.00")));
        assert_eq!(
            other.body["fulfillmentGroups"][0]["listingIds"],
            json!(["lst_1"])
        );
        let ids =
            [undecided, declined, accepted, other].map(|told| told.body["snapshotId"].clone());
        for (at, id) in ids.iter().enumerate() {
            assert!(!ids[..at].contains(id), "{at}");
        }
    }

    #[test]
    fn what_is_bought_together_has_one_currency() {
        let abroad = Listing {
            currency: "EUR",
            ..listing("lst_2", "3.00")
        };
        let lines = [
            line("cli_2", None, &[abroad]),
            line("cli_1", None, &[listing("lst_1", "3.00")]),
        ];
        let both = judged(&lines, &json!({}));
        assert_eq!(reasons(&both), [MISMATCHED, MISMATCHED]);
        assert_eq!(both.status, "needs-resolution");
        assert_eq!(subtotal(&both).unwrap(), Value::Null);
        let left = json!({ "line_outcomes": [
            { "line_id": " cli_2 ", "outcome": "removed" },
            { "lineId": "cli_1", "outcome": "checkout" },
            { "outcome": "removed" }, null,
        ] });
        let one = judged(&lines, &left);
        assert_eq!((one.status, reasons(&one)), (READY, vec![READY, READY]));
        assert_eq!(
            subtotal(&one).unwrap(),
            json!({ "amount": "6.00", "currency": "USD" })
        );
    }

    #[test]
    fn a_total_past_all_money_is_not_told() {
        let mut dear = line("cli_1", Some("lst_1"), &[]);
        dear.quantity = i64::from(i32::MAX);
        assert!(read(std::slice::from_ref(&dear), None).is_ok());
        dear.chosen.amount = Some("9999999999.99");
        assert!(read(&[dear], None).is_err());
    }
}
