//! `calculateDemandCurve`, the condition ladder it reads other conditions'
//! prices through, and the policy both run under. The arithmetic is
//! JavaScript's, on doubles, in its order, and so are its powers, logarithms
//! and exponentials.
use super::estimate::{self, DAY_MS, Weighted, cap_buyers, cumulative};
use chase_sets_pricing_js_math::{exp, log, pow};
use chase_sets_projection_runner::js::{to_fixed_2, trim};
use serde_json::{Map, Value};
use std::cmp::Reverse;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::f64::consts::LN_2;

/// `DemandCurvePolicyValue`.
#[derive(Debug, Clone, PartialEq)]
pub struct Policy {
    /// From the best condition to the worst, as the provider names them.
    pub conditions: Vec<String>,
    pub half_life_days: f64,
    pub history_days: i64,
    pub sales_limit: usize,
    pub hopeless_days: f64,
    pub fresh_for_hours: i64,
    pub minimum_per_condition: usize,
    pub percentiles: Vec<f64>,
    pub sibling_reach: f64,
    pub zipf_minimum: f64,
    pub zipf_maximum: f64,
}

impl Policy {
    /// `DEMAND_CURVE_LAUNCH_POLICY_VALUE`.
    pub(crate) fn launch() -> Self {
        let conditions = [
            "Near Mint",
            "Lightly Played",
            "Moderately Played",
            "Heavily Played",
            "Damaged",
        ];
        Self {
            conditions: conditions.map(String::from).to_vec(),
            half_life_days: 7.0,
            history_days: 90,
            sales_limit: 100,
            hopeless_days: 365.0,
            fresh_for_hours: LAUNCH_FRESH_HOURS,
            minimum_per_condition: 2,
            percentiles: (1..20).map(|step| f64::from(step * 5)).collect(),
            sibling_reach: 25.0,
            zipf_minimum: 0.0,
            zipf_maximum: 2.0,
        }
    }

    /// `decodeDemandCurvePolicyValue`. None: it throws.
    pub fn decode(value: &Value) -> Option<Self> {
        let value = value.as_object()?;
        // Added after the first published policies, so a stored one may lack it.
        let fresh_for_hours = match value.get("freshForHours") {
            None => LAUNCH_FRESH_HOURS,
            Some(stored) => whole(Some(stored), 1.0, 336.0)? as i64,
        };
        let required = [
            "conditionOrder",
            "decayHalfLifeDays",
            "historyDays",
            "salesLimit",
            "hopelessHorizonDays",
            "minimumObservationsPerCondition",
            "percentiles",
            "siblingRatioReachLimit",
            "zipfExponentBounds",
        ];
        let known = required.len() + usize::from(value.contains_key("freshForHours"));
        let zipf = value.get("zipfExponentBounds")?.as_object()?;
        if !holds(value, &required, known) || !holds(zipf, &["minimum", "maximum"], 2) {
            return None;
        }

        let conditions = value.get("conditionOrder")?.as_array()?;
        let conditions = conditions
            .iter()
            .map(|condition| {
                let condition = condition.as_str()?;
                (!condition.is_empty() && trim(condition) == condition)
                    .then(|| condition.to_owned())
            })
            .collect::<Option<Vec<_>>>()?;
        let distinct: HashSet<_> = conditions.iter().collect();
        if !(2..=20).contains(&conditions.len()) || distinct.len() != conditions.len() {
            return None;
        }
        let percentiles = value.get("percentiles")?.as_array()?;
        let percentiles = percentiles
            .iter()
            .map(|percentile| whole(Some(percentile), 1.0, 99.0))
            .collect::<Option<Vec<_>>>()?;
        if percentiles.is_empty() || !percentiles.is_sorted_by(|a, b| a < b) {
            return None;
        }
        let zipf_minimum = number(zipf.get("minimum"), 0.0, 5.0)?;
        let of = |name: &str| value.get(name);
        Some(Self {
            conditions,
            half_life_days: number(of("decayHalfLifeDays"), 1.0, 365.0)?,
            history_days: whole(of("historyDays"), 1.0, 365.0)? as i64,
            sales_limit: whole(of("salesLimit"), 1.0, 1000.0)? as usize,
            hopeless_days: whole(of("hopelessHorizonDays"), 1.0, 3650.0)?,
            fresh_for_hours,
            minimum_per_condition: whole(of("minimumObservationsPerCondition"), 1.0, 100.0)?
                as usize,
            percentiles,
            sibling_reach: number(of("siblingRatioReachLimit"), 1.0, 1000.0)?,
            zipf_minimum,
            zipf_maximum: number(zipf.get("maximum"), zipf_minimum, 5.0)?,
        })
    }

    /// A condition's place in the order.
    pub fn rank(&self, condition: &str) -> Option<usize> {
        self.conditions.iter().position(|known| known == condition)
    }
}

const LAUNCH_FRESH_HOURS: i64 = 48;

/// Whether an object has these members and no more than `known`.
fn holds(value: &Map<String, Value>, required: &[&str], known: usize) -> bool {
    value.len() == known && required.iter().all(|name| value.contains_key(*name))
}

/// Only a JSON number: this policy converts nothing.
fn number(value: Option<&Value>, minimum: f64, maximum: f64) -> Option<f64> {
    let number = value?.as_f64()?;
    (minimum..=maximum).contains(&number).then_some(number)
}

fn whole(value: Option<&Value>, minimum: f64, maximum: f64) -> Option<f64> {
    number(value, minimum, maximum).filter(|number| number.fract() == 0.0)
}

/// What a curve is built by, from four policies.
#[derive(Debug, Clone)]
pub struct Dials {
    pub curve: Policy,
    pub estimate: estimate::Policy,
    /// `minimumTradeSample` and `outlierTrimPercentile` of the stat hygiene.
    pub minimum_sample: usize,
    pub trim_percentile: f64,
    pub free_shipping: f64,
}

impl Dials {
    /// Of the values of the curve's policy, the estimate's and the provider's
    /// observations', each the launch value where there is none. The stat
    /// hygiene is the launch value. None: one of them throws.
    pub fn decode(
        curve: Option<&Value>,
        estimate: Option<&Value>,
        observation: Option<&Value>,
    ) -> Option<Self> {
        Some(Self {
            curve: curve.map_or_else(|| Some(Policy::launch()), Policy::decode)?,
            estimate: estimate.map_or(Some(estimate::Policy::LAUNCH), estimate::Policy::decode)?,
            minimum_sample: 3,
            trim_percentile: 5.0,
            free_shipping: observation.map_or(Some(5.0), free_shipping)?,
        })
    }
}

/// The one member the curve takes of `decodeProviderObservationPolicyValue`.
pub(crate) fn free_shipping(value: &Value) -> Option<f64> {
    let text = value.get("freeShippingThreshold")?.as_str()?;
    let (whole, cents) = text.split_once('.')?;
    let digits = |part: &str| part.bytes().all(|b| b.is_ascii_digit());
    (!whole.is_empty() && digits(whole) && cents.len() == 2 && digits(cents))
        .then(|| text.parse().ok())?
}

/// `CurveSale`.
#[derive(Debug, Clone, PartialEq)]
pub struct Sale {
    pub price: f64,
    pub currency: String,
    /// As the incumbent's evidence renders it: PostgreSQL's text for a
    /// provider's sale and an ISO time for a trade.
    pub sold_at: String,
    /// In milliseconds.
    pub at: i64,
    pub condition: String,
    pub source: Source,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Source {
    Trade { verified: bool, buyer: String },
    External,
}

/// `CurveSupply`.
#[derive(Debug, Clone, PartialEq)]
pub struct Supply {
    pub status: &'static str,
    pub asks: Vec<Ask>,
    pub own_seller_excluded: Option<bool>,
    /// Of truncated supply that was read cheapest first, the amount of the last
    /// ask read: every ask below it was read.
    pub read_through: Option<f64>,
}
pub const OBSERVED: &str = "observed";
pub const TRUNCATED: &str = "truncated";

#[derive(Debug, Clone, PartialEq)]
pub struct Ask {
    pub condition: String,
    pub amount: f64,
    pub seller: i32,
}

/// A span of time in which every sale is known, in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub from: i64,
    pub to: i64,
}

/// `CurvePoint`.
#[derive(Debug, Clone, PartialEq)]
pub struct Point {
    pub percentile: f64,
    pub price: String,
    /// The price before it is rounded to the cent.
    pub exact_price: f64,
    pub supply: &'static str,
    pub interval_days: Option<f64>,
    pub sellers: Option<usize>,
    pub win_share: Option<f64>,
    /// Where supply was read only in part: the share if no seller is left unread.
    pub win_share_at_most: Option<f64>,
    pub sell_days: Option<f64>,
    pub qualifying: usize,
    pub capped: bool,
    pub hopeless: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Curve {
    pub points: Vec<Point>,
    pub method: &'static str,
    pub anchor: Option<String>,
    pub exposure_start: &'static str,
    pub complete: bool,
}

/// `knownCurveSales`: those of a known condition, with a price, sold within the
/// history.
pub(crate) fn known<'a>(sales: &'a [Sale], policy: &Policy, now: i64) -> Vec<&'a Sale> {
    let since = now - policy.history_days * DAY_MS;
    sales
        .iter()
        .filter(|sale| {
            policy.rank(&sale.condition).is_some()
                && sale.price > 0.0
                && (since..=now).contains(&sale.at)
        })
        .collect()
}

/// The curve in the terms of the condition at `target`, or None below one of
/// its gates. The caller has checked the target's place in the order. Sales read
/// in parts come with the windows of those reads: the time between two of them
/// counts neither for nor against the card. Otherwise they cover the history.
pub fn calculate(
    dials: &Dials,
    sales: &[Sale],
    windows: Option<&[Window]>,
    siblings: &HashMap<String, f64>,
    target: usize,
    supply: &Supply,
    now: i64,
) -> Option<Curve> {
    let policy = &dials.curve;
    let known: Vec<Scaled> = known(sales, policy, now)
        .into_iter()
        .filter_map(|sale| {
            Some(Scaled {
                rank: policy.rank(&sale.condition)?,
                price: sale.price,
                sale,
            })
        })
        .collect();
    // The newest sales up to the limit: newest first for the ladder, and in the
    // order they came for the curve.
    let mut places: Vec<usize> = (0..known.len()).collect();
    places.sort_by_key(|place| Reverse(known[*place].sale.at));
    places.truncate(policy.sales_limit);
    let at = |places: &[usize]| places.iter().map(|place| known[*place]).collect::<Vec<_>>();
    let ladder = ladder(&at(&places), siblings, target, now, policy);
    places.sort_unstable();
    let latest = at(&places);
    let capped = latest.len() == policy.sales_limit;
    let oldest = latest.iter().map(|scaled| scaled.sale.at).min();
    let start = oldest
        .filter(|_| capped)
        .unwrap_or(now - policy.history_days * DAY_MS);
    let windows = windows.map(|windows| join(windows, start, now));
    let partly_read = match &windows {
        Some(windows) => windows.first()?.from > start,
        None => false,
    };

    let mut sales: Vec<Scaled> = latest
        .into_iter()
        .map(|scaled| Scaled {
            price: scaled.price * ladder.multipliers[scaled.rank],
            ..scaled
        })
        .collect();
    trim_tails(&mut sales, dials.trim_percentile);
    if sales.len() < dials.minimum_sample {
        return None;
    }

    let mut weighted: Vec<Weighted> = sales
        .iter()
        .map(|scaled| {
            let age_days = (now - scaled.sale.at) as f64 / DAY_MS as f64;
            let (source, buyer) = match &scaled.sale.source {
                Source::Trade {
                    verified: true,
                    buyer,
                } => (dials.estimate.verified_weight, Some(buyer.as_str())),
                Source::Trade { buyer, .. } => {
                    (dials.estimate.platform_weight, Some(buyer.as_str()))
                }
                Source::External => (dials.estimate.external_weight, None),
            };
            Weighted {
                price: scaled.price,
                weight: pow(0.5, age_days / policy.half_life_days) * source,
                buyer,
            }
        })
        .collect();
    cap_buyers(&mut weighted, dials.estimate.maximum_share);
    weighted.sort_by(|a, b| a.price.total_cmp(&b.price));
    let squares = weighted
        .iter()
        .fold(0.0, |sum, sale| sum + sale.weight * sale.weight);
    let blend = cumulative(weighted);
    let total = blend.last().map_or(0.0, |(_, sum)| *sum);
    if !total.is_finite()
        || total <= 0.0
        || !squares.is_finite()
        || squares <= 0.0
        || (total * total) / squares < dials.estimate.minimum_effective
    {
        return None;
    }

    let days = |ms: i64| ms as f64 / DAY_MS as f64;
    let hour: f64 = 1.0 / 24.0;
    let decay = LN_2 / policy.half_life_days;
    let decayed = |at: i64| exp(-decay * days(now - at)) / decay;
    let exposure = hour.max(match &windows {
        None => (1.0 - exp(-decay * hour.max(days(now - start)))) / decay,
        Some(windows) => windows.iter().fold(0.0, |sum, window| {
            sum + decayed(window.to) - decayed(window.from)
        }),
    });
    let in_exposure = |at: i64| match &windows {
        None => at >= start,
        Some(windows) => {
            let mut windows = windows.iter();
            windows.any(|window| (window.from..=window.to).contains(&at))
        }
    };
    // An ask in a worse condition counts at more than it asks, one in a better
    // condition at less.
    let read_through = supply
        .read_through
        .filter(|_| supply.status == TRUNCATED)
        .map(|amount| {
            amount
                * ladder
                    .multipliers
                    .iter()
                    .copied()
                    .fold(f64::INFINITY, f64::min)
        });
    let points = policy.percentiles.iter().map(|&percentile| {
        let price = price_at(&blend, (percentile / 100.0) * total);
        let qualifying: Vec<_> = sales
            .iter()
            .filter(|scaled| in_exposure(scaled.sale.at) && scaled.price >= price)
            .collect();
        let arrivals = qualifying.iter().fold(0.0, |sum, scaled| {
            sum + exp((-decay * (now - scaled.sale.at) as f64) / DAY_MS as f64)
        });
        let interval_days = (arrivals > 0.0).then(|| exposure / arrivals);
        let status = match read_through {
            Some(amount) if price < amount => OBSERVED,
            _ => supply.status,
        };
        let sellers_read = || {
            let cheaper = supply.asks.iter().filter(|ask| {
                let rank = policy.rank(&ask.condition);
                rank.is_some_and(|rank| ask.amount * ladder.multipliers[rank] <= price)
            });
            cheaper.map(|ask| ask.seller).collect::<HashSet<_>>().len()
        };
        let share = |sellers: usize| 1.0 / (sellers as f64 + 1.0);
        let sellers = (status == OBSERVED).then(sellers_read);
        let win_share = sellers.map(share);
        let sell_days = interval_days
            .zip(win_share)
            .map(|(interval, share)| (LN_2 * interval) / share);
        Point {
            percentile,
            price: money(price),
            exact_price: price,
            supply: status,
            interval_days,
            sellers,
            win_share,
            win_share_at_most: (read_through.is_some() && win_share.is_none())
                .then(|| share(sellers_read())),
            sell_days,
            qualifying: qualifying.len(),
            capped: capped || partly_read,
            hopeless: sell_days.is_some_and(|days| days > policy.hopeless_days),
        }
    });
    Some(Curve {
        points: points.collect(),
        method: ladder.method,
        anchor: ladder.anchor,
        exposure_start: if capped || partly_read {
            "sales-cap"
        } else {
            "history-window"
        },
        complete: sales.iter().all(|scaled| scaled.sale.complete),
    })
}

/// The parts of the windows from `earliest` to `latest`, the earliest first, those
/// that touch as one.
fn join(windows: &[Window], earliest: i64, latest: i64) -> Vec<Window> {
    let mut windows: Vec<_> = windows
        .iter()
        .map(|window| Window {
            from: window.from.max(earliest),
            to: window.to.min(latest),
        })
        .filter(|window| window.from <= window.to)
        .collect();
    windows.sort_by_key(|window| window.from);
    windows.dedup_by(|next, last| {
        let touches = next.from <= last.to;
        if touches {
            last.to = last.to.max(next.to);
        }
        touches
    });
    windows
}

/// A known sale, its condition's place and its price in the terms at hand.
#[derive(Debug, Clone, Copy)]
struct Scaled<'a> {
    rank: usize,
    price: f64,
    sale: &'a Sale,
}

/// Leaves out the prices beyond the percentile of either tail, once there are
/// enough for it to name one.
fn trim_tails(sales: &mut Vec<Scaled<'_>>, percentile: f64) {
    let mut prices: Vec<f64> = sales.iter().map(|scaled| scaled.price).collect();
    if prices.is_empty() {
        return;
    }
    prices.sort_by(f64::total_cmp);
    let trim = if (prices.len() as f64 * percentile) / 100.0 >= 1.0 {
        percentile / 100.0
    } else {
        0.0
    };
    let at = |fraction: f64| {
        let position = (prices.len() - 1) as f64 * fraction;
        let (lower, upper) = (position.floor(), position.ceil());
        let (from, to) = (prices[lower as usize], prices[upper as usize]);
        from + (to - from) * (position - lower)
    };
    let kept = at(trim)..=at(1.0 - trim);
    sales.retain(|scaled| kept.contains(&scaled.price));
}

/// The price at which the weight of the sales up to it reaches `target`.
fn price_at(sales: &[(f64, f64)], target: f64) -> f64 {
    let upper = sales.iter().position(|(_, sum)| *sum >= target);
    let upper = upper.unwrap_or(sales.len() - 1);
    let lower = upper.saturating_sub(1);
    let ((below, before), (above, after)) = (sales[lower], sales[upper]);
    let offset = if upper == lower {
        0.0
    } else {
        (target - before) / (after - before)
    };
    below + (above - below) * offset
}

/// A price of zero or more, in cents.
fn money(value: f64) -> String {
    to_fixed_2(((value + f64::EPSILON) * 100.0).round() / 100.0)
}

/// `ConditionLadder`: what a price in each condition is worth in the target's.
#[derive(Debug, PartialEq)]
struct Ladder {
    method: &'static str,
    anchor: Option<String>,
    multipliers: Vec<f64>,
}

/// `buildConditionLadder` from the newest sales, newest first.
fn ladder(
    newest: &[Scaled<'_>],
    siblings: &HashMap<String, f64>,
    target: usize,
    now: i64,
    policy: &Policy,
) -> Ladder {
    let count = policy.conditions.len();
    if let Some(exponent) = zipf_exponent(newest, now, policy) {
        let of = |rank: usize| pow((rank + 1) as f64 / (target + 1) as f64, exponent);
        return Ladder {
            method: "time-controlled-zipf",
            anchor: None,
            multipliers: (0..count).map(of).collect(),
        };
    }
    sibling_ladder(siblings, target, policy).unwrap_or_else(|| Ladder {
        method: "neutral-condition-fallback",
        anchor: None,
        multipliers: vec![1.0; count],
    })
}

/// How steeply the price falls with the condition's place, once the market's
/// drift over time is taken out. None: the sales do not tell the two apart.
fn zipf_exponent(newest: &[Scaled<'_>], now: i64, policy: &Policy) -> Option<f64> {
    let mut counts: HashMap<usize, usize> = HashMap::new();
    for scaled in newest {
        *counts.entry(scaled.rank).or_default() += 1;
    }
    let sales: Vec<_> = newest
        .iter()
        .filter(|scaled| counts[&scaled.rank] >= policy.minimum_per_condition)
        .collect();
    let ranks: HashSet<usize> = sales.iter().map(|scaled| scaled.rank).collect();
    if sales.len() < 5 || ranks.len() < 2 || !connected(&sales) {
        return None;
    }
    let mean = |values: &[f64]| values.iter().fold(0.0, |sum, v| sum + v) / values.len() as f64;
    let times: Vec<f64> = sales
        .iter()
        .map(|scaled| scaled.sale.at as f64 / DAY_MS as f64)
        .collect();
    let places: Vec<f64> = sales
        .iter()
        .map(|scaled| log((scaled.rank + 1) as f64))
        .collect();
    let (mean_time, mean_place) = (mean(&times), mean(&places));
    let square = |value: f64| value * value;
    let variance = times
        .iter()
        .fold(0.0, |sum, time| sum + square(time - mean_time));
    let both = || times.iter().zip(&places);
    let covariance = both().fold(0.0, |sum, (time, place)| {
        sum + (time - mean_time) * (place - mean_place)
    });
    let slope = if variance > 0.0 {
        covariance / variance
    } else {
        0.0
    };
    let information = both().fold(0.0, |sum, (time, place)| {
        sum + square(place - mean_place - slope * (time - mean_time))
    });
    if information < 1e-6 {
        return None;
    }

    // Four rounds of least squares, each weighing down the sales the one
    // before fitted worst.
    let history = (policy.history_days * DAY_MS) as f64;
    let features: Vec<[f64; 3]> = sales
        .iter()
        .zip(&places)
        .map(|(scaled, place)| [1.0, (scaled.sale.at - now) as f64 / history, *place])
        .collect();
    let prices: Vec<f64> = sales.iter().map(|scaled| log(scaled.price)).collect();
    let mut weights = vec![1.0; sales.len()];
    let mut fitted = [0.0; 3];
    for _ in 0..4 {
        let mut system = [[0.0; 4]; 3];
        for ((feature, price), weight) in features.iter().zip(&prices).zip(&weights) {
            for (equation, left) in system.iter_mut().zip(feature) {
                equation[3] += weight * left * price;
                for (cell, right) in equation.iter_mut().zip(feature) {
                    *cell += weight * left * right;
                }
            }
        }
        fitted = solve(system)?;
        let residuals: Vec<f64> = features
            .iter()
            .zip(&prices)
            .map(|(feature, price)| {
                let terms = feature.iter().zip(&fitted);
                price - terms.fold(0.0, |sum, (value, by)| sum + value * by)
            })
            .collect();
        let mut absolute: Vec<f64> = residuals.iter().map(|residual| residual.abs()).collect();
        absolute.sort_by(f64::total_cmp);
        let middle = absolute[absolute.len() / 2];
        let scale = if middle == 0.0 { 0.01 } else { middle } * 1.4826;
        for (weight, residual) in weights.iter_mut().zip(&residuals) {
            *weight = ((1.345 * scale) / residual.abs().max(1e-10)).min(1.0);
        }
    }
    let steepest = (-fitted[2]).min(policy.zipf_maximum);
    Some(steepest.max(policy.zipf_minimum))
}

/// Whether the periods the conditions sold in overlap into one, so no
/// condition's prices stand apart in time from the rest.
fn connected(sales: &[&Scaled<'_>]) -> bool {
    let mut periods: BTreeMap<usize, (i64, i64)> = BTreeMap::new();
    for scaled in sales {
        let at = scaled.sale.at;
        let period = periods.entry(scaled.rank).or_insert((at, at));
        *period = (period.0.min(at), period.1.max(at));
    }
    let mut periods: Vec<_> = periods.into_values().collect();
    periods.sort_unstable();
    let mut until = periods[0].1;
    periods.into_iter().all(|(from, to)| {
        let joins = from <= until;
        until = until.max(to);
        joins
    })
}

/// Gauss and Jordan's elimination of three equations with their right sides.
fn solve(mut rows: [[f64; 4]; 3]) -> Option<[f64; 3]> {
    for column in 0..3 {
        let mut pivot = column;
        for row in column + 1..3 {
            if rows[row][column].abs() > rows[pivot][column].abs() {
                pivot = row;
            }
        }
        if rows[pivot][column].abs() < 1e-10 {
            return None;
        }
        rows.swap(pivot, column);
        let divisor = rows[column][column];
        for cell in &mut rows[column][column..] {
            *cell /= divisor;
        }
        let lead = rows[column];
        for (index, row) in rows.iter_mut().enumerate() {
            if index != column {
                let factor = row[column];
                for (cell, by) in row.iter_mut().zip(lead).skip(column) {
                    *cell -= factor * by;
                }
            }
        }
    }
    Some(rows.map(|row| row[3]))
}

/// The provider's market prices of the other conditions. One without a price
/// takes that of the nearest better condition, or else the nearest worse one,
/// and none is worth more than a better one. None: no condition has a price.
fn sibling_ladder(prices: &HashMap<String, f64>, target: usize, policy: &Policy) -> Option<Ladder> {
    let count = policy.conditions.len();
    let listed = |rank: usize| {
        let price = prices.get(&policy.conditions[rank]).copied();
        price.filter(|price| *price > 0.0)
    };
    let mut ceiling = f64::INFINITY;
    let mut anchor = None;
    let mut values = Vec::with_capacity(count);
    for rank in 0..count {
        let amount = match listed(rank) {
            Some(amount) => amount,
            None => {
                let mut others = (0..rank).rev().chain(rank + 1..count);
                let (near, amount) =
                    others.find_map(|other| listed(other).map(|amount| (other, amount)))?;
                if rank == target {
                    anchor = Some(policy.conditions[near].clone());
                }
                amount
            }
        };
        ceiling = ceiling.min(amount);
        values.push(ceiling);
    }
    let floor = values[0] / policy.sibling_reach;
    for value in &mut values {
        *value = value.max(floor);
    }
    let worth = values[target];
    Some(Ladder {
        method: "sibling-market-ratio",
        anchor,
        multipliers: values.into_iter().map(|value| worth / value).collect(),
    })
}
