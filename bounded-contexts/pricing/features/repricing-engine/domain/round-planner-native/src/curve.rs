//! A Demand Curve as Pricing Goals read it, from `goals/curve-math.ts`. Every
//! function keeps the TypeScript's order of operations: another order rounds to
//! other prices.

use std::f64::consts::LN_2;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{
    Result,
    input::{CurvePoint, DemandCurve, Money, SupplyStatus, Terms},
    money::{self, times},
    number,
};

const BASIS_POINTS: i128 = 10_000;

/// A point in goal arithmetic. An interval, share or wait that is not positive
/// is absent.
#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Point {
    pub percentile: f64,
    pub price: f64,
    pub buyer_arrival_interval_days: Option<f64>,
    pub store_win_share: Option<f64>,
    pub median_sell_days: Option<f64>,
    pub supply_status: Option<SupplyStatus>,
    pub qualifying_sale_count: Option<f64>,
    pub history_capped: bool,
}

/// A point with an observed sell time.
#[derive(Clone, Copy, Debug, Serialize)]
pub(crate) struct TimedPoint {
    #[serde(skip)]
    pub days: f64,
    #[serde(flatten)]
    pub point: Point,
}

/// `GoalCurveViews`: one curve's points in the orders goals search them.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Views {
    pub by_percentile: Vec<Point>,
    pub by_price: Vec<Point>,
    /// Fastest first; it may be empty.
    pub by_sell_time: Vec<TimedPoint>,
    pub minimum_price: f64,
    pub maximum_price: f64,
}

/// A served curve and its views, which a curve without a positive price has not.
pub(crate) struct Curve<'a> {
    pub served: &'a DemandCurve,
    pub fresh_until: f64,
    pub views: Option<Views>,
}

impl<'a> Curve<'a> {
    pub(crate) fn new(served: &'a DemandCurve) -> Result<Self> {
        Ok(Self {
            served,
            fresh_until: served
                .fresh_until
                .as_deref()
                .map_or(Ok(f64::NAN), number::date)?,
            views: Views::new(&served.points)?,
        })
    }

    /// The part of the curve a plan's snapshot hashes.
    pub(crate) fn json(&self) -> Value {
        json!({
            "currencyCode": self.served.currency_code,
            "version": self.served.version,
            "points": self.served.points,
        })
    }
}

fn positive(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite() && *value > 0.0)
}

/// The median wait for a sale when the store wins the given share of buyers.
fn median_sell_days(
    interval: Option<f64>,
    share: Option<f64>,
    fallback: Option<f64>,
) -> Option<f64> {
    match (positive(interval), positive(share)) {
        (Some(interval), Some(share)) => Some(LN_2 * interval / share),
        _ => fallback,
    }
}

impl Views {
    pub(crate) fn new(points: &[CurvePoint]) -> Result<Option<Self>> {
        let mut by_percentile = Vec::with_capacity(points.len());
        for point in points {
            let price = number::decimal(&point.price_amount)?;
            if !point.percentile.is_finite() || price <= 0.0 {
                continue;
            }
            let interval = positive(point.buyer_arrival_interval_days);
            let share = positive(point.store_win_share);
            by_percentile.push(Point {
                percentile: point.percentile,
                price,
                buyer_arrival_interval_days: interval,
                store_win_share: share,
                median_sell_days: median_sell_days(interval, share, point.median_sell_days),
                supply_status: Some(point.supply_status),
                qualifying_sale_count: Some(point.qualifying_sale_count),
                history_capped: point.history_capped,
            });
        }
        by_percentile.sort_by(|a, b| number::order(a.percentile, b.percentile));
        let mut by_price = by_percentile.clone();
        by_price.sort_by(|a, b| {
            number::order(a.price, b.price).then(number::order(a.percentile, b.percentile))
        });
        let (Some(first), Some(last)) = (by_price.first(), by_price.last()) else {
            return Ok(None);
        };
        let (minimum_price, maximum_price) = (first.price, last.price);
        let mut by_sell_time: Vec<_> = by_percentile
            .iter()
            .filter(|point| point.supply_status == Some(SupplyStatus::Observed))
            .filter_map(|point| {
                let days = positive(point.median_sell_days)?;
                Some(TimedPoint {
                    days,
                    point: *point,
                })
            })
            .collect();
        by_sell_time.sort_by(|a, b| number::order(a.days, b.days));
        Ok(Some(Self {
            by_percentile,
            by_price,
            by_sell_time,
            minimum_price,
            maximum_price,
        }))
    }

    pub(crate) fn at_percentile(&self, percentile: f64) -> Point {
        let points = &self.by_percentile;
        let (first, last) = (points[0], points[points.len() - 1]);
        if percentile <= first.percentile {
            return first;
        }
        if percentile >= last.percentile {
            return last;
        }
        let upper = points.partition_point(|point| point.percentile < percentile);
        let (lower, upper) = (&points[upper - 1], &points[upper]);
        let span = upper.percentile - lower.percentile;
        between(lower, upper, (percentile - lower.percentile) / span)
    }

    pub(crate) fn at_price(&self, price: f64) -> Point {
        let points = &self.by_price;
        let (first, last) = (points[0], points[points.len() - 1]);
        if price <= first.price {
            return first;
        }
        if price >= last.price {
            return last;
        }
        let upper = points.partition_point(|point| point.price < price);
        let (lower, upper) = (&points[upper - 1], &points[upper]);
        between(
            lower,
            upper,
            (price - lower.price) / (upper.price - lower.price),
        )
    }

    /// The percentile and forecast of a price, read back as a decision reads them.
    pub(crate) fn read_back(&self, price: f64) -> ReadBack {
        let point = self.at_price(price);
        ReadBack {
            equivalent_percentile: point.percentile,
            forecast: Forecast {
                median_sell_days: point.median_sell_days,
                status: if point.supply_status != Some(SupplyStatus::Observed) {
                    ForecastStatus::Unavailable
                } else if price < self.minimum_price {
                    ForecastStatus::LowerBound
                } else if price > self.maximum_price {
                    ForecastStatus::UpperBound
                } else {
                    ForecastStatus::Interpolated
                },
            },
        }
    }
}

/// `readBackAtPrice` of a curve's points, or none where no point has a price.
pub fn read_back(points: &[CurvePoint], price: f64) -> Result<Option<Forecast>> {
    let views = Views::new(points)?;
    Ok(views.map(|views| views.read_back(price).forecast))
}

pub(crate) struct ReadBack {
    pub equivalent_percentile: f64,
    pub forecast: Forecast,
}

/// `GoalForecast`.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Forecast {
    pub median_sell_days: Option<f64>,
    pub status: ForecastStatus,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ForecastStatus {
    Interpolated,
    LowerBound,
    UpperBound,
    Unavailable,
}

/// The point whose median wait is a horizon, from at least one timed point. A
/// horizon beyond either end is that end's.
pub(crate) fn at_sell_time(points: &[TimedPoint], horizon: f64) -> Point {
    let (first, last) = (&points[0], &points[points.len() - 1]);
    if horizon <= first.days {
        return first.point;
    }
    if horizon >= last.days {
        return last.point;
    }
    let upper = points.partition_point(|point| point.days < horizon);
    let (lower, upper) = (&points[upper - 1], &points[upper]);
    between(
        &lower.point,
        &upper.point,
        horizon_ratio(lower, upper, horizon),
    )
}

/// Where a horizon falls between two points. Intervals and shares mix linearly,
/// so the median wait inverts in closed form; without them it mixes linearly
/// itself.
fn horizon_ratio(lower: &TimedPoint, upper: &TimedPoint, horizon: f64) -> f64 {
    let inputs = |timed: &TimedPoint| {
        positive(timed.point.buyer_arrival_interval_days).zip(positive(timed.point.store_win_share))
    };
    let ratio = match (inputs(lower), inputs(upper)) {
        (Some((low_interval, low_share)), Some((high_interval, high_share))) => {
            (horizon * low_share - LN_2 * low_interval)
                / (LN_2 * (high_interval - low_interval) - horizon * (high_share - low_share))
        }
        _ => (horizon - lower.days) / (upper.days - lower.days),
    };
    if ratio.is_finite() {
        number::max(0.0, number::min(1.0, ratio))
    } else {
        0.0
    }
}

fn mix(left: Option<f64>, right: Option<f64>, ratio: f64) -> Option<f64> {
    if ratio <= 0.0 {
        left
    } else if ratio >= 1.0 {
        right
    } else {
        left.zip(right)
            .map(|(left, right)| left + (right - left) * ratio)
    }
}

/// `interpolate`.
fn between(lower: &Point, upper: &Point, ratio: f64) -> Point {
    let percentile = lower.percentile + (upper.percentile - lower.percentile) * ratio;
    let interval = mix(
        lower.buyer_arrival_interval_days,
        upper.buyer_arrival_interval_days,
        ratio,
    );
    let share = mix(lower.store_win_share, upper.store_win_share, ratio);
    Point {
        percentile: number::max(0.0, number::min(100.0, percentile)),
        price: to_cent(lower.price + (upper.price - lower.price) * ratio),
        buyer_arrival_interval_days: interval,
        store_win_share: share,
        median_sell_days: median_sell_days(
            interval,
            share,
            mix(lower.median_sell_days, upper.median_sell_days, ratio),
        ),
        supply_status: lower
            .supply_status
            .filter(|status| upper.supply_status == Some(*status)),
        qualifying_sale_count: mix(
            lower.qualifying_sale_count,
            upper.qualifying_sale_count,
            ratio,
        ),
        history_capped: lower.history_capped || upper.history_capped,
    }
}

/// `roundCurrency`.
pub(crate) fn to_cent(value: f64) -> f64 {
    number::round(value * 100.0) / 100.0
}

/// `netProceedsAtPrice`: signed, and exact until the total becomes a number.
pub fn net_proceeds(price: f64, terms: &Terms) -> Result<f64> {
    let cents = money::big(number::round(price * 100.0))?;
    Ok(net_proceeds_in_millionths(cents, terms)? as f64 / 1_000_000.0)
}

pub(crate) fn net_proceeds_in_millionths(cents: i128, terms: &Terms) -> Result<i128> {
    Ok(times(cents, BASIS_POINTS)?
        - capped(
            times(cents, terms.platform_fee_relative_bps.into())?
                + in_basis_points(&terms.platform_fee_fixed_per_unit_amount)?,
            terms.platform_fee_cap_per_unit_amount.as_ref(),
        )?
        - capped(
            times(cents, terms.seller_handling_relative_bps.into())?,
            terms.seller_handling_cap_per_unit_amount.as_ref(),
        )?
        - in_basis_points(&terms.seller_handling_fixed_per_unit_amount)?)
}

/// An amount in ten-thousandths of a cent.
fn in_basis_points(money: &Money) -> Result<i128> {
    Ok(money::cents(&money.amount)? * BASIS_POINTS)
}

fn capped(cost: i128, cap: Option<&Money>) -> Result<i128> {
    match cap {
        Some(cap) => Ok(cost.min(in_basis_points(cap)?)),
        None => Ok(cost),
    }
}
