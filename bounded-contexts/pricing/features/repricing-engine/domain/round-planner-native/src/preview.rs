//! What a seller's portfolio would list for under other horizons and other Daily
//! Return Hurdles, from `portfolio/preview.ts` and `portfolio/horizon-value-curve.ts`.
//! Neither prices a listing, and a round never runs them.

use std::cell::RefCell;

use chase_sets_pricing_js_math::{exp, log, pow};
use serde::Serialize;
use serde_json::{Map, json};

use crate::{
    Refusal, Result,
    curve::{Curve, Forecast, ForecastStatus},
    goals::Goal,
    input::{DemandCurve, Document, Economics, Hurdle, Terms},
    money, number,
    portfolio::{HORIZON_FIT_SAMPLES, Member, Portfolio, sha256, snapshot_hash},
    search::log_spaced,
};

/// The Daily Return Hurdles a sweep evaluates when its caller names none, ascending.
pub const DAILY_RETURN_HURDLES: [f64; 6] = [0.0025, 0.005, 0.0075, 0.01, 0.015, 0.02];

/// A share of the headroom this near its floor or ceiling says nothing of the slope.
const SATURATION_LIMIT: f64 = 1e-3;
const MINIMUM_FIT_SAMPLES: usize = 3;

/// A curve in its portfolio's currency, whose code it carries. Every listing of its
/// product shares it.
pub struct PreviewCurve<'a>(Curve<'a>);

impl<'a> PreviewCurve<'a> {
    pub fn new(served: &'a DemandCurve) -> Result<Self> {
        Curve::new(served).map(Self)
    }
}

/// `HurdleSweepListing`: a listing in its portfolio's currency.
pub struct PreviewListing<'a> {
    listing_id: &'a str,
    /// In cents. Without a price it is outside the portfolio's value.
    current: i128,
    curve: Option<&'a Curve<'a>>,
    economics: Option<&'a Document<Economics>>,
    /// What each hurdle decided, since portfolios share listings and hurdles.
    decided: RefCell<Vec<(f64, Option<Decided>)>>,
}

/// The price profit per day decides at a hurdle.
#[derive(Clone, Copy)]
struct Decided {
    cents: i128,
    forecast: Forecast,
}

/// What a portfolio lists for at each sampled horizon.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HorizonModel {
    /// None when no listing can be modeled.
    pub samples: Vec<HorizonSample>,
    /// The horizon after which waiting longer adds value ever more slowly.
    pub knee_days: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HorizonSample {
    pub horizon_days: f64,
    pub value_amount: String,
}

/// The portfolio under profit per day at one Daily Return Hurdle.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HurdleScenario {
    pub daily_return_hurdle: f64,
    /// One copy of every listing with a current price, at its decided price or
    /// else its current one.
    pub one_copy_value_amount: String,
    pub modeled: usize,
    pub raised: usize,
    pub lowered: usize,
    pub held: usize,
    pub wait: Option<Wait>,
}

/// The forecast sell times of the modeled decisions.
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Wait {
    pub median_days: f64,
    pub p90_days: f64,
}

impl<'a> PreviewListing<'a> {
    pub fn new(
        listing_id: &'a str,
        current_price_amount: &str,
        curve: Option<&'a PreviewCurve<'a>>,
        economics: Option<&'a Document<Economics>>,
    ) -> Result<Self> {
        Ok(Self {
            listing_id,
            current: money::cents(current_price_amount)?,
            curve: curve.map(|own| &own.0),
            economics,
            decided: RefCell::default(),
        })
    }

    fn member(&self) -> Member<'_> {
        Member {
            listing_id: self.listing_id,
            current: self.current,
            curve: self.curve,
            constraint: None,
        }
    }

    /// `decideAtHurdle`: None holds the listing at its current price.
    fn at_hurdle(&self, hurdle: f64) -> Result<Option<Decided>> {
        let known = self.decided.borrow();
        if let Some((_, decided)) = known.iter().find(|(own, _)| *own == hurdle) {
            return Ok(*decided);
        }
        drop(known);
        let decided = self.decide(hurdle)?;
        self.decided.borrow_mut().push((hurdle, decided));
        Ok(decided)
    }

    fn decide(&self, hurdle: f64) -> Result<Option<Decided>> {
        let (Some(curve), Some(Economics::Resolved(terms))) =
            (self.curve, self.economics.map(|own| &**own))
        else {
            return Ok(None);
        };
        let terms = Terms {
            daily_return_hurdle: Hurdle {
                effective_value: hurdle,
            },
            ..terms.clone()
        };
        let decision = registered("profit-per-day")?.solve(curve, Some(&terms), &Map::new(), 0)?;
        let (Ok(decision), Some(views)) = (decision, &curve.views) else {
            return Ok(None);
        };
        let cents = money::cents(&decision.selected_price_amount)?;
        Ok(Some(Decided {
            cents,
            forecast: views.read_back(cents as f64 / 100.0).forecast,
        }))
    }
}

/// `portfolioHorizonModel`: the portfolio's value with every modeled listing
/// priced at one horizon, at log-spaced horizons across the observed range.
pub fn horizon_model(listings: &[&PreviewListing]) -> Result<HorizonModel> {
    let members = listings.iter().map(|listing| listing.member()).collect();
    model(&Portfolio::new(registered("hold-value")?, members)?)
}

pub(crate) fn model(portfolio: &Portfolio) -> Result<HorizonModel> {
    if portfolio.modeled == 0 {
        return Ok(HorizonModel::default());
    }
    let mut samples = Vec::with_capacity(HORIZON_FIT_SAMPLES);
    let mut values = Vec::with_capacity(HORIZON_FIT_SAMPLES);
    for horizon_days in log_spaced(portfolio.range, HORIZON_FIT_SAMPLES) {
        let mut cents = 0;
        for listing in &portfolio.baseline {
            cents += listing.at_horizon(horizon_days)?.selected;
        }
        values.push((horizon_days, cents as f64 / 100.0));
        samples.push(HorizonSample {
            horizon_days,
            value_amount: money::amount(cents)?,
        });
    }
    Ok(HorizonModel {
        samples,
        knee_days: knee_days(&values),
    })
}

/// `horizonKneeDays` of `fitHorizonValueCurve`: a weighted least squares fit of the
/// headroom's logit against the log of the horizon. The first and last value are the
/// floor and ceiling. None without headroom or three samples between them.
fn knee_days(samples: &[(f64, f64)]) -> Option<f64> {
    let (floor, ceiling) = (samples.first()?.1, samples.last()?.1);
    let headroom = ceiling - floor;
    if headroom.is_nan() || headroom <= 0.0 {
        return None;
    }
    let interior: Vec<_> = samples
        .iter()
        .map(|(horizon, value)| (log(*horizon), (value - floor) / headroom))
        .filter(|(_, share)| *share > SATURATION_LIMIT && *share < 1.0 - SATURATION_LIMIT)
        .collect();
    if interior.len() < MINIMUM_FIT_SAMPLES {
        return None;
    }
    let (mut sum, mut x, mut y, mut xx, mut xy) = (0.0, 0.0, 0.0, 0.0, 0.0);
    for (log_horizon, share) in interior {
        let weight = share * (1.0 - share);
        let logit = log(share / (1.0 - share));
        sum += weight;
        x += weight * log_horizon;
        y += weight * logit;
        xx += weight * log_horizon * log_horizon;
        xy += weight * log_horizon * logit;
    }
    let denominator = sum * xx - x * x;
    if denominator.is_nan() || denominator <= 0.0 {
        return None;
    }
    let steepness = (sum * xy - x * y) / denominator;
    let midpoint = exp(-(y - steepness * x) / sum / steepness);
    // Gain per doubling of the horizon slows fastest where captured headroom is
    // this many times what remains.
    let odds = 2.0 + 3_f64.sqrt();
    (steepness > 0.0 && midpoint > 0.0 && midpoint.is_finite())
        .then(|| midpoint * pow(odds, 1.0 / steepness))
}

/// The scenarios of `sweepDailyReturnHurdles`, in the order of the hurdles given.
pub fn sweep(listings: &[&PreviewListing], hurdles: &[f64]) -> Result<Vec<HurdleScenario>> {
    hurdles
        .iter()
        .map(|hurdle| scenario(listings, *hurdle))
        .collect()
}

fn scenario(listings: &[&PreviewListing], hurdle: f64) -> Result<HurdleScenario> {
    let mut value = 0;
    let (mut modeled, mut raised, mut lowered, mut held) = (0, 0, 0, 0);
    let mut waits = Vec::new();
    for listing in listings {
        if listing.current <= 0 {
            continue;
        }
        let decided = listing.at_hurdle(hurdle)?;
        let cents = decided.map_or(listing.current, |decided| decided.cents);
        value += cents;
        *match cents.cmp(&listing.current) {
            std::cmp::Ordering::Greater => &mut raised,
            std::cmp::Ordering::Less => &mut lowered,
            std::cmp::Ordering::Equal => &mut held,
        } += 1;
        let forecast = decided.map(|decided| decided.forecast);
        if let Some(forecast) = forecast.filter(|own| own.status != ForecastStatus::Unavailable) {
            modeled += 1;
            waits.extend(forecast.median_sell_days);
        }
    }
    waits.sort_by(|a, b| number::order(*a, *b));
    Ok(HurdleScenario {
        daily_return_hurdle: hurdle,
        one_copy_value_amount: money::amount(value)?,
        modeled,
        raised,
        lowered,
        held,
        wait: quantile(&waits, 0.5)
            .zip(quantile(&waits, 0.9))
            .map(|(median_days, p90_days)| Wait {
                median_days,
                p90_days,
            }),
    })
}

fn registered(goal: &str) -> Result<&'static Goal> {
    Goal::find(goal, 1.0).ok_or(Refusal::Unread("a preview of an unregistered goal"))
}

/// The first of some ordered values whose running count reaches a share of them.
fn quantile(ordered: &[f64], share: f64) -> Option<f64> {
    let count = (ordered.len() as f64 * share).ceil() as usize;
    ordered.get(count.saturating_sub(1)).copied()
}

/// The `snapshotHash` of a sweep: everything its scenarios read.
pub fn sweep_hash(currency: &str, listings: &[&PreviewListing]) -> Result<String> {
    let members: Vec<_> = listings.iter().map(|listing| listing.member()).collect();
    let portfolio = snapshot_hash(currency, &members)?;
    let mut priced: Vec<_> = listings.iter().filter(|own| own.current > 0).collect();
    priced.sort_by(|a, b| number::text_order(a.listing_id, b.listing_id));
    let economics: Vec<_> = priced
        .iter()
        .map(|own| json!([own.listing_id, own.economics.map(Document::json)]))
        .collect();
    Ok(sha256(
        &json!({ "portfolio": portfolio, "economics": economics }),
    ))
}
