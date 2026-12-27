//! The sell-time forecasts a round fixes beside a price that a goal chose, from
//! `forecast-ledger/domain`. Each keeps the TypeScript's order of operations.

use std::{collections::BTreeMap, f64::consts::LN_2};

use chase_sets_pricing_js_math::{exp, log};
use serde::Serialize;

use crate::{
    Result,
    anchors::GoalTrace,
    curve::{ForecastStatus, Views},
    input::CurvePoint,
    number,
};

const DAY_MS: i64 = 24 * 60 * 60 * 1_000;
const WEEK_MS: i64 = 7 * DAY_MS;

/// One provider week of sales in the curve's own condition, variant and language.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ConditionSales {
    /// When the week began, in milliseconds since the epoch.
    pub week_start: i64,
    pub transactions: i64,
}

/// `ForecastCurve`: the curve a round read and the sales of its condition.
#[derive(Clone, Copy, Debug)]
pub struct ForecastCurve<'a> {
    /// The model that built the curve.
    pub model: &'a str,
    pub points: &'a [CurvePoint],
    pub sales: &'a [ConditionSales],
}

/// A median sell time and the model it came from.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SellTime<'a> {
    pub median_sell_days: f64,
    pub model: &'a str,
}

/// `withForecasts`: every registered forecast of a price that a goal chose, by
/// kind. A kind without a usable input is absent, and without a curve all are.
pub fn forecasts<'a>(
    goal: &GoalTrace,
    price: &str,
    priced_at: i64,
    curve: Option<&ForecastCurve<'a>>,
) -> Result<BTreeMap<&'static str, SellTime<'a>>> {
    let Some(curve) = curve else {
        return Ok(BTreeMap::new());
    };
    let price = number::decimal(price)?;
    let read_back = match goal.forecast_status {
        ForecastStatus::Unavailable => None,
        _ => goal.forecast_median_sell_days,
    };
    let kinds = [
        ("curve", read_back, curve.model),
        (
            "buyer-choice",
            buyer_choice(curve.points, price),
            "2026-08-11-cohort",
        ),
        (
            "condition-rate",
            condition_rate(curve, price, priced_at)?,
            "annual-buckets-v1",
        ),
    ];
    Ok(kinds
        .into_iter()
        .filter_map(|(kind, days, model)| {
            let median_sell_days = days.filter(|days| days.is_finite() && *days > 0.0)?;
            let forecast = SellTime {
                median_sell_days,
                model,
            };
            Some((kind, forecast))
        })
        .collect())
}

/// `estimateBuyerChoiceSellDays`, of the interval at the curve's lowest percentile
/// with one and the most competing sellers on the curve.
fn buyer_choice(points: &[CurvePoint], price: f64) -> Option<f64> {
    let mut ordered: Vec<_> = points.iter().collect();
    ordered.sort_by(|a, b| number::order(a.percentile, b.percentile));
    let interval = ordered
        .iter()
        .filter_map(|point| point.buyer_arrival_interval_days)
        .find(|interval| *interval > 0.0)?;
    let sellers = points
        .iter()
        .filter_map(|point| point.competing_seller_count)
        .reduce(number::max)?;
    if !interval.is_finite() || !sellers.is_finite() || sellers < 0.0 || price <= 0.0 {
        return None;
    }
    let rate = -3.5172 - 0.4478 * log(interval) - 0.1997 * log(sellers + 1.0)
        + 0.8246 * log(price / (price + 1.49));
    Some(LN_2 / exp(rate))
}

/// `conditionRateMedianSellDays` over `estimateConditionSaleIntervalDays`.
fn condition_rate(curve: &ForecastCurve, price: f64, at: i64) -> Result<Option<f64>> {
    let Some(views) = Views::new(curve.points)? else {
        return Ok(None);
    };
    let share = views.at_price(price).store_win_share;
    let sold = |days: i64| {
        let start = at - days * DAY_MS;
        let within =
            |week: &&ConditionSales| week.week_start + WEEK_MS > start && week.week_start <= at;
        curve
            .sales
            .iter()
            .filter(within)
            .map(|week| week.transactions)
            .sum::<i64>() as f64
    };
    let (year, quarter) = (sold(364), sold(91));
    if year == 0.0 {
        return Ok(None);
    }
    let rate = (year / 364.0 + quarter / 91.0) / 2.0;
    let interval = Some(1.0 / rate).filter(|interval| interval.is_finite() && *interval > 0.0);
    // The views hold a share only when it is positive.
    Ok(interval
        .zip(share)
        .map(|(interval, share)| LN_2 * interval / share))
}
