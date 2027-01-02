//! Portfolio Plans: one horizon across every listing that anchors on one goal.
//! From `portfolio/portfolio.ts`.

use serde::{Serialize, Serializer, ser::SerializeStruct};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    Refusal, Result,
    curve::{Curve, Views, at_sell_time},
    goals::{Decision, Feature, Goal, GoalUnavailable, Parameters, Rationale, UNREAD_SUPPLY},
    js,
    money::{self, Rounding, divide, times},
    number,
    preview::DAILY_RETURN_HURDLES,
    search::{BISECTION_STEPS, HORIZON_SAMPLES, Range},
};

/// A value within this many basis points of its target matches it.
const VALUE_TOLERANCE_BPS: i128 = 1;
const MINIMUM_VALUE_TOLERANCE_CENTS: i128 = 1;
const MINIMUM_HORIZON_DAYS: f64 = 0.1;
/// The horizons of a portfolio with no observed sell time.
const UNOBSERVED: Range = Range {
    minimum_days: 1.0,
    maximum_days: 365.0,
};
/// Horizons a preview samples to fit a portfolio's value.
pub(crate) const HORIZON_FIT_SAMPLES: usize = 24;
/// A price read back at fewer sales than this is sparse.
const SPARSE_SALE_COUNT: f64 = 3.0;

/// `PORTFOLIO_SOLVER_POLICY`. Every plan id hashes it whole, values the planner
/// does not use included.
fn solver_policy() -> Value {
    json!({
        "horizonSampleCount": HORIZON_SAMPLES,
        "bisectionSteps": BISECTION_STEPS,
        "bestCycleSampleCount": 128,
        "horizonFitSampleCount": HORIZON_FIT_SAMPLES,
        "valueToleranceBps": VALUE_TOLERANCE_BPS as i64,
        "minimumValueToleranceCents": MINIMUM_VALUE_TOLERANCE_CENTS as i64,
        "minimumHorizonDays": MINIMUM_HORIZON_DAYS,
        "unobservedHorizonRange": {
            "minimumDays": UNOBSERVED.minimum_days,
            "maximumDays": UNOBSERVED.maximum_days,
        },
        "sparseQualifyingSaleCount": SPARSE_SALE_COUNT,
        "pageSize": 500,
        "sweepDailyReturnHurdles": DAILY_RETURN_HURDLES,
    })
}

/// `sha256` of a value's canonical JSON.
pub fn sha256(value: &Value) -> String {
    let digest = Sha256::digest(js::identity(value));
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// One listing of a portfolio.
pub(crate) struct Member<'a> {
    pub listing_id: &'a str,
    /// Its current price in cents. Without one it stays out of the baseline.
    pub current: i128,
    /// None when no curve is fresh in the listing's currency.
    pub curve: Option<&'a Curve<'a>>,
    pub constraint: Option<Constraint<'a>>,
}

/// The stages that follow a listing's anchor: the price it ends at when its goal
/// anchors it at a price, and a hash of everything they read.
pub(crate) struct Constraint<'a> {
    pub identity: String,
    pub apply: Box<dyn Fn(i128) -> Result<i128> + 'a>,
}

/// `PortfolioPlan`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub plan_id: String,
    pub snapshot_hash: String,
    pub goal_id: &'static str,
    pub goal_version: u32,
    pub currency_code: String,
    pub parameters: Parameters,
    #[serde(flatten)]
    pub outcome: PlanOutcome,
}

/// What a plan resolved, and what it does to each listing in listing-id order.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOutcome {
    pub status: PlanStatus,
    pub resolved_horizon_days: f64,
    pub target_value_amount: String,
    pub resolved_value_amount: String,
    pub value_difference_amount: String,
    pub value_tolerance_amount: String,
    pub reachable_value_range: ReachableRange,
    pub counts: Counts,
    pub listings: Vec<PlanListing>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PlanStatus {
    Matched,
    Boundary,
    Infeasible,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReachableRange {
    pub minimum_amount: String,
    pub maximum_amount: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counts {
    pub listings: usize,
    pub modeled: usize,
    pub unavailable_baseline: usize,
    pub raised: usize,
    pub lowered: usize,
    pub held: usize,
    pub sparse: usize,
    pub capped: usize,
}

/// `PortfolioListingResult`.
#[derive(Clone, Debug, PartialEq)]
pub struct PlanListing {
    pub listing_id: String,
    pub plan_price_amount: Option<String>,
    /// How the plan prices the listing, or why it holds it.
    pub decision: Result<Decision, GoalUnavailable>,
}

impl Serialize for PlanListing {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut json = serializer.serialize_struct("PlanListing", 4)?;
        json.serialize_field("listingId", &self.listing_id)?;
        json.serialize_field("planPriceAmount", &self.plan_price_amount)?;
        json.serialize_field("decision", &self.decision.as_ref().ok())?;
        json.serialize_field("heldReason", &self.decision.as_ref().err())?;
        json.end()
    }
}

/// A listing's share of a round's plan, and the anchor the plan stands in for.
#[derive(Clone, Copy)]
pub(crate) struct Assignment<'a> {
    pub plan_id: &'a str,
    pub anchor_index: usize,
    pub listing: &'a PlanListing,
}

/// How a goal resolved its portfolio, in cents.
pub(crate) struct Resolution {
    pub status: PlanStatus,
    pub horizon_days: f64,
    pub target: i128,
    pub resolved: i128,
    pub tolerance: i128,
    pub minimum: i128,
    pub maximum: i128,
}

/// `PreparedPortfolio`.
pub(crate) struct Portfolio<'a> {
    /// The listings with a current price, in listing-id order.
    pub baseline: Vec<Prepared<'a>>,
    unpriced: Vec<&'a str>,
    /// How many of the baseline the plan prices; it holds the rest.
    pub modeled: usize,
    pub baseline_cents: i128,
    /// The horizons over which a modeled price changes.
    pub range: Range,
}

pub(crate) struct Prepared<'a> {
    listing_id: &'a str,
    current: i128,
    /// Its curve, or why the plan holds it.
    pub views: Result<&'a Views, GoalUnavailable>,
    constraint: Option<Constraint<'a>>,
}

/// A listing at one horizon: what its goal anchors it at, unless it is held, and
/// the price it ends at.
pub(crate) struct Priced {
    anchor: Option<i128>,
    pub selected: i128,
}

impl Prepared<'_> {
    /// `priceAtHorizon`.
    pub(crate) fn at_horizon(&self, horizon: f64) -> Result<Priced> {
        let Ok(views) = self.views else {
            return Ok(Priced {
                anchor: None,
                selected: self.current,
            });
        };
        let anchor = money::from_price(at_sell_time(&views.by_sell_time, horizon).price)?;
        let selected = match &self.constraint {
            Some(constraint) => (constraint.apply)(anchor)?,
            None => anchor,
        };
        Ok(Priced {
            anchor: Some(anchor),
            selected,
        })
    }
}

impl<'a> Portfolio<'a> {
    /// `preparePortfolio`.
    pub(crate) fn new(goal: &Goal, mut members: Vec<Member<'a>>) -> Result<Self> {
        members.sort_by(|a, b| number::text_order(a.listing_id, b.listing_id));
        let mut repeated: Vec<_> = members
            .windows(2)
            .filter(|pair| pair[0].listing_id == pair[1].listing_id)
            .map(|pair| pair[0].listing_id)
            .collect();
        repeated.dedup();
        if !repeated.is_empty() {
            return Err(Refusal::Thrown(format!(
                "A portfolio lists each listing once; repeated: {}.",
                repeated.join(", ")
            )));
        }
        let mut baseline = Vec::new();
        let mut unpriced = Vec::new();
        let (mut shortest, mut longest) = (f64::INFINITY, 0.0);
        for member in members {
            if member.current <= 0 {
                unpriced.push(member.listing_id);
                continue;
            }
            let views = member
                .curve
                .ok_or(GoalUnavailable::CurveEmpty)
                .and_then(|curve| goal.views(curve))
                .and_then(|views| match views.reaches_unread_supply(f64::INFINITY) {
                    true => Err(UNREAD_SUPPLY),
                    false => Ok(views),
                })
                .and_then(
                    |views| match (views.by_sell_time.first(), views.by_sell_time.last()) {
                        (Some(first), Some(last)) => {
                            shortest = number::min(shortest, first.days);
                            longest = number::max(longest, last.days);
                            Ok(views)
                        }
                        _ => Err(GoalUnavailable::CurveFeatureMissing(
                            Feature::MedianSellDays,
                        )),
                    },
                );
            baseline.push(Prepared {
                listing_id: member.listing_id,
                current: member.current,
                views,
                constraint: member.constraint,
            });
        }
        let modeled = baseline.iter().filter(|listing| listing.views.is_ok());
        Ok(Self {
            modeled: modeled.count(),
            baseline_cents: baseline.iter().map(|listing| listing.current).sum(),
            range: if longest == 0.0 {
                UNOBSERVED
            } else {
                Range {
                    minimum_days: number::max(MINIMUM_HORIZON_DAYS, shortest),
                    maximum_days: longest,
                }
            },
            baseline,
            unpriced,
        })
    }

    /// `buildPortfolioPlan`, less its identity.
    pub(crate) fn plan(
        &self,
        parameters: &Parameters,
        resolution: &Resolution,
    ) -> Result<PlanOutcome> {
        let mut counts = Counts {
            listings: self.baseline.len() + self.unpriced.len(),
            modeled: self.modeled,
            unavailable_baseline: self.unpriced.len(),
            ..Counts::default()
        };
        let mut listings: Vec<_> = self
            .unpriced
            .iter()
            .map(|listing_id| PlanListing {
                listing_id: (*listing_id).to_owned(),
                plan_price_amount: None,
                decision: Err(GoalUnavailable::CurrentPriceMissing),
            })
            .collect();
        for listing in &self.baseline {
            let priced = listing.at_horizon(resolution.horizon_days)?;
            *match priced.selected.cmp(&listing.current) {
                std::cmp::Ordering::Greater => &mut counts.raised,
                std::cmp::Ordering::Less => &mut counts.lowered,
                std::cmp::Ordering::Equal => &mut counts.held,
            } += 1;
            let plan_price = money::amount(priced.selected)?;
            let decision = match (listing.views, priced.anchor) {
                (Ok(views), Some(anchor)) => {
                    let price = priced.selected as f64 / 100.0;
                    let point = views.at_price(price);
                    let sales = point.qualifying_sale_count;
                    if sales.is_none_or(|sales| sales < SPARSE_SALE_COUNT) {
                        counts.sparse += 1;
                    }
                    if point.history_capped {
                        counts.capped += 1;
                    }
                    let read_back = views.read_back(price);
                    Ok(Decision {
                        selected_price_amount: plan_price.clone(),
                        unconstrained_price_amount: money::amount(anchor)?,
                        equivalent_percentile: read_back.equivalent_percentile,
                        forecast: read_back.forecast,
                        unprofitable: false,
                        rationale: Rationale {
                            parameters: parameters.clone(),
                            daily_return_hurdle: None,
                            net_proceeds: None,
                        },
                    })
                }
                (held, _) => Err(held.err().unwrap_or(GoalUnavailable::CurveEmpty)),
            };
            listings.push(PlanListing {
                listing_id: listing.listing_id.to_owned(),
                plan_price_amount: Some(plan_price),
                decision,
            });
        }
        listings.sort_by(|a, b| number::text_order(&a.listing_id, &b.listing_id));
        Ok(PlanOutcome {
            status: resolution.status,
            resolved_horizon_days: resolution.horizon_days,
            target_value_amount: money::amount(resolution.target)?,
            resolved_value_amount: money::amount(resolution.resolved)?,
            value_difference_amount: money::signed_amount(resolution.resolved - resolution.target)?,
            value_tolerance_amount: money::amount(resolution.tolerance)?,
            reachable_value_range: ReachableRange {
                minimum_amount: money::amount(resolution.minimum)?,
                maximum_amount: money::amount(resolution.maximum)?,
            },
            counts,
            listings,
        })
    }
}

/// `valueToleranceCents`: how far from a target a value still matches it.
pub(crate) fn tolerance(target: i128) -> Result<i128> {
    let relative = divide(
        times(target, VALUE_TOLERANCE_BPS)?,
        10_000,
        Rounding::Nearest,
    )?;
    Ok(relative.max(MINIMUM_VALUE_TOLERANCE_CENTS))
}

/// The `snapshotHash` and `planId` of a goal's plan for some listings.
pub(crate) fn identities(
    goal: &Goal,
    parameters: &Parameters,
    currency: &str,
    members: &[Member],
) -> Result<(String, String)> {
    let snapshot_hash = snapshot_hash(currency, members)?;
    let plan_id = sha256(&json!({
        "goalId": goal.id,
        "goalVersion": goal.version,
        "parameters": parameters,
        "policy": solver_policy(),
        "snapshotHash": snapshot_hash,
    }));
    Ok((snapshot_hash, plan_id))
}

/// The `snapshotHash` of a portfolio: everything a plan reads of its listings.
pub(crate) fn snapshot_hash(currency: &str, members: &[Member]) -> Result<String> {
    let mut members: Vec<_> = members.iter().collect();
    members.sort_by(|a, b| number::text_order(a.listing_id, b.listing_id));
    let mut listings = Vec::with_capacity(members.len());
    for member in members {
        listings.push(json!({
            "listingId": member.listing_id,
            "currentPriceAmount": money::amount(member.current)?,
            "constraint": member.constraint.as_ref().map(|own| &own.identity),
            "curve": member.curve.map(Curve::json),
        }));
    }
    Ok(sha256(
        &json!({ "currencyCode": currency, "listings": listings }),
    ))
}
