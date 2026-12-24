//! `evaluateSellerComplianceCohort` for an activated policy, the only one the
//! sweep evaluates. The incumbent's branches for a policy that is not activated,
//! or whose start is unknown, cannot be reached from it and are left out.
use crate::{
    Stop,
    history::Segment,
    locale_compare,
    policy::{Cancelled, Policy, Rule, Source},
};
use chase_sets_projection_runner::time::{civil_from_days, days_from_civil, days_in_month};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::ops::Range;
use std::sync::Arc;

pub(crate) const DAY_MS: i64 = 86_400_000;

/// One of the seller's completed sales.
#[derive(Debug, Clone)]
pub struct Sale {
    pub payment: String,
    pub order: String,
    pub at: i64,
    pub currency: Option<String>,
    /// Captured, with no anomaly or mismatch recorded.
    pub sound: bool,
    pub refunded: Option<i64>,
    pub refund_cap: Option<i64>,
    pub cancelled: bool,
    pub net: Option<i64>,
    pub fee: Option<i64>,
    pub shipping: Option<i64>,
    /// `classification_inputs` as stored.
    pub inputs: Value,
}

/// `CohortState` and `DisclosureBand`. An outside seller has no band.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Standing {
    pub member: bool,
    pub disclosed: bool,
}

pub(crate) const OUTSIDE: Standing = Standing {
    member: false,
    disclosed: false,
};

/// What was last recorded of the seller.
#[derive(Debug, Clone, Copy)]
pub struct Previous {
    pub standing: Standing,
    pub entry: Option<i64>,
    pub exit: Option<i64>,
    /// The latest transition. Every new one lies strictly after it.
    pub transition: Option<i64>,
}

pub struct Input {
    pub sales: Vec<Sale>,
    pub policy: Arc<Policy>,
    /// The instant from which `policy` is in force, and the policies before it.
    pub revision: i64,
    pub prior: Vec<Segment>,
    pub at: i64,
    pub previous: Option<Previous>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evaluation {
    pub standing: Standing,
    pub entry: Option<i64>,
    /// When the change of band this evaluation makes took effect.
    pub band: Option<i64>,
    pub exit: Option<i64>,
    pub window: Option<(i64, i64)>,
    pub next: Option<i64>,
    pub qualifying: usize,
    pub gross: i128,
    pub unclassifiable: usize,
}

/// Year and month, from 1, of a count of months since year 0.
fn month(index: i64) -> (i64, i64) {
    (index.div_euclid(12), index.rem_euclid(12) + 1)
}

fn month_index(at: i64) -> i64 {
    let (year, month, _) = civil_from_days(at.div_euclid(DAY_MS));
    year * 12 + month - 1
}

fn month_start(index: i64) -> i64 {
    let (year, month) = month(index);
    days_from_civil(year, month, 1) * DAY_MS
}

fn month_days(index: i64) -> i64 {
    let (year, month) = month(index);
    days_in_month(year, month)
}

/// `addUtcMonths`: clamped to the target month's last day.
pub fn add_utc_months(at: i64, months: i64) -> i64 {
    let (_, _, day) = civil_from_days(at.div_euclid(DAY_MS));
    let index = month_index(at) + months;
    month_start(index) + (day.min(month_days(index)) - 1) * DAY_MS + at.rem_euclid(DAY_MS)
}

fn matches_rule(input: &Value, rule: &Rule) -> bool {
    let is = |value: Option<&Value>| value.and_then(Value::as_str) == Some(rule.value.as_str());
    match rule.source {
        Source::ProductId => is(input.get("productId")),
        Source::CatalogItemId => is(input.get("catalogItemId")),
        Source::SelectedOptionId => {
            let options = input.get("selectedOptions").and_then(Value::as_array);
            options.is_some_and(|options| {
                options.iter().any(|option| {
                    is(Some(option))
                        || ["optionId", "id", "value"]
                            .iter()
                            .any(|key| is(option.get(key)))
                })
            })
        }
        Source::GradedCard => match input.get("gradedCard") {
            None | Some(Value::Null | Value::Bool(false)) => false,
            Some(_) if rule.value == "graded" || rule.value == "true" => true,
            graded => is(graded) || is(graded.and_then(|card| card.get("gradingCompany"))),
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Qualifying,
    Unclassifiable,
    Excluded,
}

fn classify(sale: &Sale, policy: &Policy) -> Class {
    let refunded = sale.refunded.is_some() && sale.refunded == sale.refund_cap;
    let cancelled = sale.cancelled
        && match policy.cancelled {
            Cancelled::Exclude => true,
            Cancelled::ExcludeIfFullyRefunded => refunded,
            Cancelled::Count => false,
        };
    if sale.currency.as_ref() != Some(&policy.currency)
        || !sale.sound
        || refunded && policy.excludes_refunded
        || cancelled
    {
        return Class::Excluded;
    }
    let lines = sale.inputs.as_array().map_or(&[][..], Vec::as_slice);
    let matched = lines
        .iter()
        .filter(|line| policy.rules.iter().any(|rule| matches_rule(line, rule)))
        .count();
    if matched > 0 && (matched == lines.len() || policy.counts_mixed) {
        Class::Qualifying
    } else {
        Class::Unclassifiable
    }
}

/// The sale's gross when it qualifies and is known.
fn amount(sale: &Sale, policy: &Policy) -> Option<i128> {
    let counts = match classify(sale, policy) {
        Class::Qualifying => true,
        Class::Unclassifiable => policy.counts_unclassifiable,
        Class::Excluded => false,
    };
    if !counts {
        return None;
    }
    let item = i128::from(sale.net?) + i128::from(sale.fee?);
    Some(if policy.adds_shipping {
        item + i128::from(sale.shipping?)
    } else {
        item
    })
}

fn qualifies(count: usize, gross: i128, policy: &Policy, threshold: i128) -> bool {
    let count = count as i128;
    let least = i128::from(policy.transactions);
    if policy.inclusive {
        count >= least && gross >= threshold
    } else {
        count > least && gross > threshold
    }
}

/// The seller's sales, in order, as one policy reads them.
struct Reading<'a> {
    sales: &'a [Sale],
    policy: &'a Policy,
    amounts: Vec<Option<i128>>,
}

/// A run of window starts that hold the same qualifying sales.
struct Run {
    first: i64,
    last: i64,
    lookback: i64,
    count: usize,
    gross: i128,
}

struct Winner {
    start: i64,
    end: i64,
    /// The sales inside it, qualifying or not.
    sales: Range<usize>,
    count: usize,
    gross: i128,
}

struct Found {
    winner: Option<Winner>,
    disclosed: bool,
    next: Option<i64>,
    eligible: Range<usize>,
}

impl Found {
    fn standing(&self) -> Standing {
        Standing {
            member: self.winner.is_some(),
            disclosed: self.disclosed,
        }
    }
}

/// `calendarPieces`. Adding months is a constant shift within each piece, and
/// jumps backwards between the days it clamps, so no search may cross one.
fn calendar_pieces(first: i64, last: i64, months: [i64; 2]) -> Vec<i64> {
    let mut boundaries = vec![first, last + 1];
    for index in month_index(first).. {
        let start = month_start(index);
        if start > last {
            break;
        }
        boundaries.push(start);
        for shift in months {
            let clamped = month_days(index + shift)..month_days(index);
            boundaries.extend(clamped.map(|day| start + day * DAY_MS));
        }
    }
    boundaries.retain(|at| (first..=last + 1).contains(at));
    boundaries.sort_unstable();
    boundaries.dedup();
    boundaries
}

impl<'a> Reading<'a> {
    fn new(sales: &'a [Sale], policy: &'a Policy) -> Self {
        let amounts = sales.iter().map(|sale| amount(sale, policy)).collect();
        Self {
            sales,
            policy,
            amounts,
        }
    }

    /// `qualifyingRuns`: every run of window starts whose sales qualify, in order.
    fn runs(&self, eligible: Range<usize>) -> Vec<Run> {
        let (mut times, mut sums) = (Vec::new(), vec![0]);
        let mut sum = 0;
        for index in eligible {
            if let Some(amount) = self.amounts[index] {
                times.push(self.sales[index].at);
                sum += amount;
                sums.push(sum);
            }
        }
        let (Some(&earliest), Some(&last)) = (times.first(), times.last()) else {
            return Vec::new();
        };
        let (window, lookback) = (self.policy.window_months, self.policy.lookback_months);
        let first = earliest - (window * 32 + 3) * DAY_MS;
        let pieces = calendar_pieces(first, last, [window, lookback]);
        let mut runs = Vec::new();
        for piece in pieces.windows(2) {
            let (left, right) = (piece[0], piece[1] - 1);
            let shift = add_utc_months(left, window) - left;
            let lookback = add_utc_months(left, lookback) - left;
            let mut cuts = vec![left, right + 1];
            let inside = |at: &i64| left < *at && *at <= right;
            for time in &times {
                cuts.extend([time + 1, time - shift + 1].iter().filter(|at| inside(at)));
            }
            cuts.sort_unstable();
            cuts.dedup();
            for cut in cuts.windows(2) {
                let from = times.partition_point(|time| *time < cut[0]);
                let to = times.partition_point(|time| *time < cut[0] + shift);
                let (count, gross) = (to - from, sums[to] - sums[from]);
                if qualifies(count, gross, self.policy, self.policy.gross) {
                    runs.push(Run {
                        first: cut[0],
                        last: cut[1] - 1,
                        lookback,
                        count,
                        gross,
                    });
                }
            }
        }
        runs
    }

    /// `evaluateAt`.
    fn at(&self, at: i64) -> Found {
        let policy = self.policy;
        let reach = (policy.lookback_months * 31 + 3) * DAY_MS;
        let from = self.sales.partition_point(|sale| at - sale.at > reach);
        let eligible = from..self.sales.partition_point(|sale| sale.at < at).max(from);
        let runs = self.runs(eligible.clone());
        let winner = runs.iter().find_map(|run| {
            let start = run.first.max(at - run.lookback);
            (start <= run.last && start < at).then(|| self.window(start, eligible.clone()))
        });
        let discloses = |count, gross| qualifies(count, gross, policy, policy.disclosure);
        let disclosed = winner.as_ref().is_some_and(|w| discloses(w.count, w.gross));
        // Runs are in order of their starts, not of when they expire.
        let mut through = at;
        let mut next = None;
        for run in &runs {
            let expiry = run.last + run.lookback + 1;
            if expiry <= through {
                continue;
            }
            if through > at && discloses(run.count, run.gross) != disclosed {
                next = Some(through);
                break;
            }
            through = expiry;
        }
        Found {
            winner,
            disclosed,
            next: next.or((through > at).then_some(through)),
            eligible,
        }
    }

    /// `candidateAt`.
    fn window(&self, start: i64, eligible: Range<usize>) -> Winner {
        let end = add_utc_months(start, self.policy.window_months);
        let inside = |at: i64| {
            let sales = &self.sales[eligible.clone()];
            eligible.start + sales.partition_point(|sale| sale.at < at)
        };
        let sales = inside(start)..inside(end);
        let amounts = self.amounts[sales.clone()].iter().flatten();
        Winner {
            start,
            end,
            count: amounts.clone().count(),
            gross: amounts.sum(),
            sales,
        }
    }

    /// `thresholdEffectiveAt`: the sale with which the window first qualifies.
    fn reached(&self, winner: &Winner, threshold: i128) -> Option<i64> {
        let (mut count, mut gross) = (0, 0);
        for index in winner.sales.clone() {
            let Some(amount) = self.amounts[index] else {
                continue;
            };
            count += 1;
            gross += amount;
            if qualifies(count, gross, self.policy, threshold) {
                return Some(self.sales[index].at);
            }
        }
        None
    }
}

/// What a walk back over a seller's history needs.
struct Walk<'a> {
    at: i64,
    revision: i64,
    /// Each policy from its own start. None inside: not activated.
    segments: Vec<(i64, Option<Reading<'a>>)>,
    sales: &'a [Sale],
    expired: &'a dyn Fn() -> bool,
}

impl Walk<'_> {
    /// `firstInstant`: the first instant after `lower` at which the seller's
    /// standing holds. `member_walk`: sales cannot end a membership.
    fn first(
        &self,
        lower: Option<i64>,
        holds: impl Fn(Standing) -> bool,
        member_walk: bool,
    ) -> Result<Option<i64>, Stop> {
        let lower = lower.ok_or(Stop::Evaluation)?;
        let starts = self.segments.iter().map(|segment| segment.0);
        let mut policies: Vec<i64> = starts.chain([self.revision, self.at]).collect();
        policies.sort_unstable();
        let mut boundaries = policies.clone();
        boundaries.extend(self.sales.iter().map(|sale| sale.at + 1));
        boundaries.sort_unstable();
        // Per segment, whether no sale can bring the standing about.
        let mut settled: HashMap<usize, bool> = HashMap::new();
        let mut at = lower + 1;
        while at <= self.at {
            if (self.expired)() {
                return Err(Stop::Late);
            }
            // The policy evaluated has the last segment. Before the first one the
            // history says nothing, which is not evidence of a transition.
            let segment = if at >= self.revision {
                self.segments.len().checked_sub(1)
            } else {
                let earlier = &self.segments[..self.segments.len() - 1];
                earlier.iter().rposition(|segment| segment.0 <= at)
            };
            let reading = segment.map(|index| self.segments[index].1.as_ref());
            let found = reading.flatten().map(|reading| reading.at(at));
            let standing = match (&found, reading) {
                (Some(found), _) => Some(found.standing()),
                (None, Some(_)) => Some(OUTSIDE),
                (None, None) => None,
            };
            if standing.is_some_and(&holds) {
                let sale = self.sales.partition_point(|sale| sale.at < at - 1);
                let by_sale = self.sales.get(sale).is_some_and(|sale| sale.at == at - 1);
                let by_policy = self.segments.iter().any(|segment| segment.0 == at);
                let back = by_sale && !by_policy && at - 1 > lower;
                return Ok(Some(if back { at - 1 } else { at }));
            }
            let skips_sales = segment.is_some_and(|index| match &self.segments[index].1 {
                None => true,
                Some(reading) => *settled
                    .entry(index)
                    .or_insert_with(|| settled_by(reading, &holds, member_walk)),
            });
            let boundaries = if skips_sales { &policies } else { &boundaries };
            let boundary = boundaries.get(boundaries.partition_point(|b| *b <= at));
            let next = found.and_then(|found| found.next);
            match boundary.copied().into_iter().chain(next).min() {
                Some(next) => at = next,
                None => break,
            }
        }
        Ok(None)
    }
}

/// Within one policy no sale can remove a membership when every amount is zero or
/// more, nor bring about a standing that all of them together do not reach.
fn settled_by(reading: &Reading, holds: impl Fn(Standing) -> bool, member_walk: bool) -> bool {
    let amounts = || reading.amounts.iter().flatten();
    let (count, gross) = (amounts().count(), amounts().sum());
    let policy = reading.policy;
    let member = qualifies(count, gross, policy, policy.gross);
    let disclosed = qualifies(count, gross, policy, policy.disclosure);
    let standing = |member, disclosed| Standing { member, disclosed };
    let possible = holds(OUTSIDE)
        || member && holds(standing(true, false))
        || member && disclosed && holds(standing(true, true));
    amounts().all(|amount| *amount >= 0) && (member_walk || !possible)
}

/// `bySaleKey`. The ids of sales at one instant are compared as text.
fn order(sales: &mut [Sale]) -> Result<(), Stop> {
    sales.sort_by_key(|sale| sale.at);
    for tied in sales.chunk_by_mut(|a, b| a.at == b.at) {
        if let [first, others @ ..] = &*tied {
            for sale in others {
                locale_compare(&first.payment, &sale.payment)?;
                locale_compare(&first.order, &sale.order)?;
            }
        }
        let by = |a: &str, b: &str| locale_compare(a, b).unwrap_or(Ordering::Equal);
        tied.sort_by(|a, b| by(&a.payment, &b.payment).then_with(|| by(&a.order, &b.order)));
    }
    Ok(())
}

/// Where the seller stands at `input.at`, and when it came to. `expired` is asked
/// between the steps of a walk and ends it.
pub fn evaluate(mut input: Input, expired: &dyn Fn() -> bool) -> Result<Evaluation, Stop> {
    order(&mut input.sales)?;
    input.prior.sort_by_key(|segment| segment.from);
    let Input {
        sales,
        policy,
        revision,
        prior,
        at,
        previous,
    } = &input;
    let now = Reading::new(sales, policy);
    let found = now.at(*at);
    let standing = found.standing();
    let walk = || Walk {
        at: *at,
        revision: *revision,
        segments: prior
            .iter()
            .map(|s| (s.from, s.policy.as_deref()))
            .chain([(*revision, Some(&**policy))])
            .map(|(from, policy)| (from, policy.map(|policy| Reading::new(sales, policy))))
            .collect(),
        sales,
        expired,
    };
    // Without the latest transition the row's own instant applies.
    let since = |fallback: Option<i64>| previous.and_then(|p| p.transition).or(fallback);
    let member = previous.filter(|previous| previous.standing.member);
    let (mut entry, mut band, mut exit) = (None, None, None);
    match (member, &found.winner) {
        (Some(member), None) => {
            let left = walk().first(since(member.entry), |s| !s.member, true)?;
            exit = Some(left.ok_or(Stop::Evaluation)?);
        }
        (Some(member), Some(winner)) => {
            entry = member.entry.or_else(|| now.reached(winner, policy.gross));
            if standing.disclosed != member.standing.disclosed {
                let own = member.entry.filter(|_| !member.standing.disclosed);
                let moved =
                    walk().first(since(own), |s| s.disclosed == standing.disclosed, false)?;
                band = Some(moved.ok_or(Stop::Evaluation)?);
            }
        }
        (None, Some(winner)) => match since(previous.and_then(|previous| previous.exit)) {
            // The first admission dates at the sales that qualify.
            None => {
                entry = now.reached(winner, policy.gross);
                if standing.disclosed {
                    band = now.reached(winner, policy.disclosure);
                }
            }
            Some(left) => {
                let walk = walk();
                let back = walk.first(Some(left), |s| s.member, false)?;
                let back = back.ok_or(Stop::Evaluation)?;
                entry = Some(back);
                if standing.disclosed {
                    let moved = walk.first(Some(back - 1), |s| s.disclosed, false)?;
                    band = Some(moved.ok_or(Stop::Evaluation)?);
                }
            }
        },
        (None, None) => exit = previous.and_then(|previous| previous.exit),
    }
    let eligible = &sales[found.eligible.clone()];
    let expiries = eligible
        .iter()
        .map(|sale| add_utc_months(sale.at, policy.window_months))
        .filter(|expiry| expiry > at);
    let next = found.winner.as_ref();
    let next = next.and_then(|_| found.next.into_iter().chain(expiries).min());
    let unclassifiable = |sale: &&Sale| classify(sale, policy) == Class::Unclassifiable;
    Ok(Evaluation {
        standing,
        entry,
        band,
        exit,
        window: found.winner.as_ref().map(|w| (w.start, w.end)),
        next,
        qualifying: found.winner.as_ref().map_or(0, |winner| winner.count),
        gross: found.winner.as_ref().map_or(0, |winner| winner.gross),
        unclassifiable: eligible.iter().filter(unclassifiable).count(),
    })
}

/// A transition as the ledger names it.
pub(crate) const ENTERED: &str = "entered";
pub(crate) const EXITED: &str = "exited";
pub(crate) const BAND_CHANGED: &str = "disclosure-band-changed";

/// The transitions `writeSellerComplianceCohort` records from `prior`, each with
/// its instant. It refuses one that is not dated, is dated after `observed`, or
/// does not follow the ledger's last.
pub fn transitions(
    prior: Standing,
    ledger: Option<i64>,
    evaluation: &Evaluation,
    observed: i64,
) -> Result<Vec<(&'static str, i64)>, Stop> {
    let now = evaluation.standing;
    let kinds = if prior.member != now.member {
        if now.member {
            let band = now.disclosed.then_some((BAND_CHANGED, evaluation.band));
            [(ENTERED, evaluation.entry)]
                .into_iter()
                .chain(band)
                .collect()
        } else {
            vec![(EXITED, evaluation.exit)]
        }
    } else if prior.disclosed != now.disclosed {
        vec![(BAND_CHANGED, evaluation.band)]
    } else {
        Vec::new()
    };
    let mut dated = Vec::new();
    let mut last = None;
    for (kind, at) in kinds {
        let at = at.filter(|at| *at <= observed).ok_or(Stop::Evaluation)?;
        if last.is_some_and(|last| at < last) || ledger.is_some_and(|ledger| at <= ledger) {
            return Err(Stop::Evaluation);
        }
        last = Some(at);
        dated.push((kind, at));
    }
    Ok(dated)
}
