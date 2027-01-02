//! Pricing Goals: what a `curve-objective` anchor prices a listing for. From
//! `goals/registry.ts`, `goals/portfolio-goal.ts` and the five registered goals.

use std::collections::BTreeMap;

use chase_sets_pricing_js_math::{exp, pow};
use serde::{Serialize, Serializer};
use serde_json::{Map, Value};

use crate::{
    Refusal, Result,
    curve::{Curve, Forecast, ForecastStatus, Point, Views, at_sell_time, net_proceeds, to_cent},
    input::Terms,
    js, money, number,
    portfolio::{
        Member, Plan, PlanOutcome, PlanStatus, Portfolio, Resolution, identities, tolerance,
    },
    search::{self, Range},
};

/// Log-spaced sell times `profit-per-day` scores before it refines the best.
const BEST_RETURN_SAMPLES: usize = 64;

/// How often a stretch beside an unread price is halved to rule it out. What is
/// left then counts as possible.
const UNREAD_STRETCH_HALVINGS: usize = 12;

/// Why a goal has no price where the best may be one whose competitors were not
/// all read.
pub(crate) const UNREAD_SUPPLY: GoalUnavailable =
    GoalUnavailable::CurveFeatureMissing(Feature::StoreWinShare);

/// The longest horizon a goal may name: `hopelessHorizonDays` of the compiled
/// Demand Curve policy.
pub(crate) const LONGEST_HORIZON_DAYS: f64 = 365.0;

/// A goal's parameters with their defaults filled.
pub type Parameters = BTreeMap<&'static str, f64>;

/// A registered `PricingGoalDefinition`. Every registered version is selectable.
#[derive(Debug)]
pub struct Goal {
    pub id: &'static str,
    pub version: u32,
    pub parameters: &'static [Parameter],
    pub required_curve_features: &'static [Feature],
    pub requires_economics: bool,
    solver: Solver,
}

/// A parameter's default and inclusive bounds.
#[derive(Debug, Serialize)]
pub struct Parameter {
    #[serde(skip)]
    pub name: &'static str,
    pub default: f64,
    pub minimum: f64,
    pub maximum: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Feature {
    BuyerArrivalIntervalDays,
    StoreWinShare,
    MedianSellDays,
}

#[derive(Debug)]
enum Solver {
    /// Picks the curve point one listing is priced at.
    Listing(fn(&Views, &Parameters, Option<&Terms>) -> Result<Choice>),
    /// Finds the one horizon that prices a whole portfolio.
    Portfolio(fn(&Portfolio, &Parameters) -> Result<Resolution>),
}

type Choice = std::result::Result<Point, GoalUnavailable>;

/// `GoalUnavailableReason`: why a goal has no price for a listing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GoalUnavailable {
    CurveEmpty,
    CurveFeatureMissing(Feature),
    EconomicsUnavailable,
    EconomicsCurrencyMismatch,
    CurrentPriceMissing,
}

impl GoalUnavailable {
    pub fn reason(self) -> &'static str {
        match self {
            Self::CurveEmpty => "curve-empty",
            Self::CurveFeatureMissing(Feature::BuyerArrivalIntervalDays) => {
                "curve-feature-missing:buyerArrivalIntervalDays"
            }
            Self::CurveFeatureMissing(Feature::StoreWinShare) => {
                "curve-feature-missing:storeWinShare"
            }
            Self::CurveFeatureMissing(Feature::MedianSellDays) => {
                "curve-feature-missing:medianSellDays"
            }
            Self::EconomicsUnavailable => "economics-unavailable",
            Self::EconomicsCurrencyMismatch => "economics-currency-mismatch",
            Self::CurrentPriceMissing => "current-price-missing",
        }
    }
}

impl Serialize for GoalUnavailable {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.reason())
    }
}

/// `GoalDecision`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename = "decision", rename_all = "camelCase")]
pub struct Decision {
    pub selected_price_amount: String,
    pub unconstrained_price_amount: String,
    pub equivalent_percentile: f64,
    pub forecast: Forecast,
    pub unprofitable: bool,
    pub rationale: Rationale,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rationale {
    pub parameters: Parameters,
    pub daily_return_hurdle: Option<f64>,
    pub net_proceeds: Option<String>,
}

const TIMED: &[Feature] = &[Feature::BuyerArrivalIntervalDays, Feature::StoreWinShare];

static GOALS: [Goal; 5] = [
    Goal {
        id: "cash-target",
        version: 1,
        parameters: &[
            Parameter {
                name: "amount",
                default: 100.0,
                minimum: 0.01,
                maximum: 9_999_999_999.99,
            },
            Parameter {
                name: "days",
                default: 30.0,
                minimum: 1.0,
                maximum: LONGEST_HORIZON_DAYS,
            },
        ],
        required_curve_features: TIMED,
        requires_economics: false,
        solver: Solver::Portfolio(cash_target),
    },
    Goal {
        id: "fixed-percentile",
        version: 1,
        parameters: &[Parameter {
            name: "percentile",
            default: 65.0,
            minimum: 1.0,
            maximum: 99.0,
        }],
        required_curve_features: &[],
        requires_economics: false,
        solver: Solver::Listing(fixed_percentile),
    },
    Goal {
        id: "hold-value",
        version: 1,
        parameters: &[],
        required_curve_features: TIMED,
        requires_economics: false,
        solver: Solver::Portfolio(hold_value),
    },
    Goal {
        id: "profit-per-day",
        version: 1,
        parameters: &[],
        required_curve_features: TIMED,
        requires_economics: true,
        solver: Solver::Listing(profit_per_day),
    },
    Goal {
        id: "target-horizon",
        version: 1,
        parameters: &[Parameter {
            name: "horizonDays",
            default: 30.0,
            minimum: 1.0,
            maximum: LONGEST_HORIZON_DAYS,
        }],
        required_curve_features: TIMED,
        requires_economics: false,
        solver: Solver::Listing(target_horizon),
    },
];

/// Every registered goal, in id order.
pub fn goals() -> &'static [Goal] {
    &GOALS
}

impl Goal {
    /// `resolvePricingGoal`. None is a version that was retired.
    pub(crate) fn find(id: &str, version: f64) -> Option<&'static Self> {
        GOALS
            .iter()
            .find(|goal| goal.id == id && f64::from(goal.version) == version)
    }

    /// Whether a round decides the goal across every listing that reaches it.
    pub fn plans_a_portfolio(&self) -> bool {
        matches!(self.solver, Solver::Portfolio(_))
    }

    /// `requireValidParameters`.
    pub(crate) fn fill(&self, given: &Map<String, Value>) -> Result<Parameters> {
        let mut unknown: Vec<_> = given
            .keys()
            .filter(|name| !self.parameters.iter().any(|own| own.name == name.as_str()))
            .cloned()
            .collect();
        js::sort(&mut unknown);
        let mut rejected: Vec<_> = unknown
            .iter()
            .map(|name| format!("goal-parameter-unknown {name}"))
            .collect();
        let mut filled = Parameters::new();
        for own in self.parameters {
            let value = given
                .get(own.name)
                .map_or(Some(own.default), Value::as_f64)
                .filter(|value| (own.minimum..=own.maximum).contains(value));
            match value {
                Some(value) => {
                    filled.insert(own.name, value);
                }
                None => rejected.push(format!("goal-parameter-out-of-bounds {}", own.name)),
            }
        }
        if rejected.is_empty() {
            return Ok(filled);
        }
        Err(Refusal::Thrown(format!(
            "Pricing Goal {}@{} parameters were not validated: {}.",
            self.id,
            self.version,
            rejected.join(", ")
        )))
    }

    /// `goalCurveViews`: the curve's views, or why the goal cannot decide on it.
    pub(crate) fn views<'c>(&self, curve: &'c Curve) -> Result<&'c Views, GoalUnavailable> {
        let views = curve.views.as_ref().ok_or(GoalUnavailable::CurveEmpty)?;
        let missing = self.required_curve_features.iter().find(|feature| {
            !views.by_percentile.iter().any(|point| {
                match feature {
                    Feature::BuyerArrivalIntervalDays => point.buyer_arrival_interval_days,
                    Feature::StoreWinShare => point.store_win_share,
                    Feature::MedianSellDays => point.median_sell_days,
                }
                .is_some()
            })
        });
        match missing {
            Some(feature) => Err(GoalUnavailable::CurveFeatureMissing(*feature)),
            None => Ok(views),
        }
    }

    /// `solve`: the price of one listing alone, whose current price is `current`
    /// cents. A portfolio goal plans a portfolio of that one listing.
    pub(crate) fn solve(
        &self,
        curve: &Curve,
        economics: Option<&Terms>,
        parameters: &Map<String, Value>,
        current: i128,
    ) -> Result<Result<Decision, GoalUnavailable>> {
        let parameters = self.fill(parameters)?;
        let views = match self.views(curve) {
            Ok(views) => views,
            Err(reason) => return Ok(Err(reason)),
        };
        let select = match self.solver {
            Solver::Listing(select) => select,
            Solver::Portfolio(_) if current <= 0 => {
                return Ok(Err(GoalUnavailable::CurrentPriceMissing));
            }
            Solver::Portfolio(_) => {
                let sole = Member {
                    listing_id: "listing",
                    current,
                    curve: Some(curve),
                    constraint: None,
                };
                let mut listings = self.plan(vec![sole], &parameters)?.listings;
                return Ok(listings.remove(0).decision);
            }
        };
        let terms = match (self.requires_economics, economics) {
            (false, _) => None,
            (true, None) => return Ok(Err(GoalUnavailable::EconomicsUnavailable)),
            (true, Some(terms)) => {
                let curve_currency = curve.served.currency_code.as_deref().unwrap_or_default();
                if terms.currency.to_uppercase() != curve_currency.to_uppercase() {
                    return Ok(Err(GoalUnavailable::EconomicsCurrencyMismatch));
                }
                Some(terms)
            }
        };
        let requested = match select(views, &parameters, terms)? {
            Ok(point) => point,
            Err(reason) => return Ok(Err(reason)),
        };
        if self
            .required_curve_features
            .contains(&Feature::StoreWinShare)
            && views.reaches_unread_supply(requested.price)
        {
            return Ok(Err(UNREAD_SUPPLY));
        }
        let price = to_cent(requested.price);
        let read_back = views.read_back(price);
        let net = match terms {
            Some(terms) => Some(net_proceeds(price, terms)?),
            None => None,
        };
        let amount = money::amount(money::from_price(price)?)?;
        Ok(Ok(Decision {
            selected_price_amount: amount.clone(),
            unconstrained_price_amount: amount,
            equivalent_percentile: read_back.equivalent_percentile,
            forecast: read_back.forecast,
            unprofitable: net.is_some_and(|net| net <= 0.0),
            rationale: Rationale {
                parameters,
                daily_return_hurdle: terms.map(|terms| terms.daily_return_hurdle.effective_value),
                net_proceeds: net.map(money::signed_from_price).transpose()?,
            },
        }))
    }

    /// `solvePortfolio`: one plan across every listing that reaches the goal.
    pub(crate) fn plan_portfolio(
        &self,
        currency: &str,
        members: Vec<Member>,
        parameters: &Map<String, Value>,
    ) -> Result<Plan> {
        let parameters = self.fill(parameters)?;
        let (snapshot_hash, plan_id) = identities(self, &parameters, currency, &members)?;
        let outcome = self.plan(members, &parameters)?;
        Ok(Plan {
            plan_id,
            snapshot_hash,
            goal_id: self.id,
            goal_version: self.version,
            currency_code: currency.to_owned(),
            parameters,
            outcome,
        })
    }

    /// Prices a portfolio at the one horizon the goal resolves for it.
    fn plan(&self, members: Vec<Member>, parameters: &Parameters) -> Result<PlanOutcome> {
        let Solver::Portfolio(resolve) = self.solver else {
            return Err(Refusal::Unread("a portfolio of a goal that plans none"));
        };
        let portfolio = Portfolio::new(self, members)?;
        let resolution = resolve(&portfolio, parameters)?;
        portfolio.plan(parameters, &resolution)
    }
}

fn fixed_percentile(curve: &Views, parameters: &Parameters, _: Option<&Terms>) -> Result<Choice> {
    Ok(Ok(curve.at_percentile(parameters["percentile"])))
}

/// The price whose median wait is the horizon.
fn target_horizon(curve: &Views, parameters: &Parameters, _: Option<&Terms>) -> Result<Choice> {
    if curve.by_sell_time.is_empty() {
        return Ok(Err(GoalUnavailable::CurveFeatureMissing(
            Feature::MedianSellDays,
        )));
    }
    Ok(Ok(at_sell_time(
        &curve.by_sell_time,
        parameters["horizonDays"],
    )))
}

/// The wait with the best Net Proceeds discounted at the Daily Return Hurdle. A
/// loss is not discounted, so without a profit the least loss wins.
fn profit_per_day(curve: &Views, _: &Parameters, terms: Option<&Terms>) -> Result<Choice> {
    let points = &curve.by_sell_time;
    let (Some(first), Some(last)) = (points.first(), points.last()) else {
        return Ok(Err(GoalUnavailable::CurveFeatureMissing(
            Feature::MedianSellDays,
        )));
    };
    let Some(terms) = terms else {
        return Ok(Err(GoalUnavailable::EconomicsUnavailable));
    };
    let hurdle = terms.daily_return_hurdle.effective_value;
    let waits = Range {
        minimum_days: first.days,
        maximum_days: last.days,
    };
    let discounted = |net: f64, days: f64| {
        if net > 0.0 {
            net * exp(-hurdle * days)
        } else {
            net
        }
    };
    let best = search::maximize(&search::log_spaced(waits, BEST_RETURN_SAMPLES), |days| {
        let net = net_proceeds(at_sell_time(points, days).price, terms)?;
        Ok(discounted(net, days))
    })?
    .ok_or_else(|| {
        Refusal::thrown("Profit per day needs finite Net Proceeds and Daily Return Hurdle.")
    })?;
    // A price whose competitors were not all read may be the best one. It is not
    // when it earns less even without them.
    let better_wait = if hurdle < 0.0 {
        number::max
    } else {
        number::min
    };
    let worth = |point: &Point| -> Result<(f64, f64)> {
        let days = point.median_sell_days.unwrap_or(f64::NAN);
        Ok((net_proceeds(point.price, terms)?, days))
    };
    for stretch in curve.unread_stretches() {
        // The parts still to rule out, the lower one last.
        let mut parts = vec![(0.0, 1.0, UNREAD_STRETCH_HALVINGS)];
        while let Some((from, to, halvings)) = parts.pop() {
            let (low, low_days) = worth(&stretch.at(from))?;
            let (high, high_days) = worth(&stretch.at(to))?;
            // No price between is worth more than the better net of the two ends
            // after the better of their waits.
            let most = discounted(number::max(low, high), better_wait(low_days, high_days));
            if most <= best.value {
                continue;
            }
            if halvings == 0 || discounted(high, high_days) > best.value {
                return Ok(Err(UNREAD_SUPPLY));
            }
            let middle = (from + to) / 2.0;
            parts.push((middle, to, halvings - 1));
            parts.push((from, middle, halvings - 1));
        }
    }
    Ok(Ok(at_sell_time(points, best.horizon_days)))
}

/// The horizon at which the portfolio lists for what it lists for today.
fn hold_value(portfolio: &Portfolio, _: &Parameters) -> Result<Resolution> {
    let target = portfolio.baseline_cents;
    let value = |horizon: f64| -> Result<f64> {
        let mut sum = 0;
        for listing in &portfolio.baseline {
            sum += listing.at_horizon(horizon)?.selected;
        }
        Ok(sum as f64)
    };
    let (best, samples) = search::closest(portfolio.range, value, target as f64)?;
    let tolerance = tolerance(target)?;
    // Sums of cents, so whole numbers.
    let resolved = best.value as i128;
    let (minimum, maximum) = extremes(samples.iter().map(|sample| sample.value));
    let status = if portfolio.modeled == 0 {
        PlanStatus::Infeasible
    } else if (resolved - target).abs() <= tolerance {
        PlanStatus::Matched
    } else if target < minimum - tolerance || target > maximum + tolerance {
        PlanStatus::Boundary
    } else {
        PlanStatus::Infeasible
    };
    Ok(Resolution {
        status,
        horizon_days: best.horizon_days,
        target,
        resolved,
        tolerance,
        minimum,
        maximum,
    })
}

/// The longest horizon whose expected sales within the window reach the amount,
/// or the one that comes nearest when none does.
fn cash_target(portfolio: &Portfolio, parameters: &Parameters) -> Result<Resolution> {
    let (amount, window) = (parameters["amount"], parameters["days"]);
    let target = money::big(number::round(amount * 100.0))?;
    let tolerance = tolerance(target)?;
    let value = |horizon: f64| expected_sales(portfolio, horizon, window);
    let least = (target - tolerance) as f64;
    let (meeting, samples) = search::longest(portfolio.range, value, least)?;
    let (horizon_days, reached) = match meeting {
        Some(best) => (best.horizon_days, best.value),
        None => {
            let horizons: Vec<_> = samples.iter().map(|sample| sample.horizon_days).collect();
            let best = search::maximize(&horizons, value)?.ok_or_else(|| {
                Refusal::thrown("Cannot read properties of undefined (reading 'argument')")
            })?;
            (best.horizon_days, best.value)
        }
    };
    let values = samples.iter().map(|sample| sample.value);
    let (minimum, maximum) = extremes(values.chain([reached]).map(number::round));
    Ok(Resolution {
        status: match meeting {
            _ if portfolio.modeled == 0 => PlanStatus::Infeasible,
            None => PlanStatus::Boundary,
            Some(_) => PlanStatus::Matched,
        },
        horizon_days,
        target,
        resolved: number::round(reached) as i128,
        tolerance,
        minimum,
        maximum,
    })
}

/// Expected Realized Value in cents: each modeled listing's price times its
/// chance of a sale within the window.
fn expected_sales(portfolio: &Portfolio, horizon: f64, window: f64) -> Result<f64> {
    let mut sum = 0.0;
    for listing in &portfolio.baseline {
        let priced = listing.at_horizon(horizon)?;
        let Ok(views) = listing.views else {
            continue;
        };
        let forecast = views.read_back(priced.selected as f64 / 100.0).forecast;
        let median = forecast.median_sell_days.filter(|median| *median > 0.0);
        if let (Some(median), true) = (median, forecast.status != ForecastStatus::Unavailable) {
            sum += priced.selected as f64 * (1.0 - pow(0.5, window / median));
        }
    }
    Ok(sum)
}

/// The lowest and highest of whole numbers of cents.
fn extremes(values: impl Iterator<Item = f64> + Clone) -> (i128, i128) {
    (
        values.clone().fold(f64::INFINITY, number::min) as i128,
        values.fold(f64::NEG_INFINITY, number::max) as i128,
    )
}
