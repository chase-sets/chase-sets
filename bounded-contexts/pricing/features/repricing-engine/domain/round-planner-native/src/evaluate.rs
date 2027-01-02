//! One listing's next price: the stages every price passes after its anchor, and
//! what the round records of them. From `evaluate.ts`.

use std::cell::OnceCell;

use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::{
    Result,
    anchors::{AnchorTrace, ExhaustedAnchor, Found, GoalTrace, Resolved},
    curve::net_proceeds,
    goals::Goal,
    guardrails::{Evidence, ShippingThresholdTrace, SnapOutcome, SnapReason},
    input::{Adjustment, Anchor, Directive, Floor, Listing, Rounding, Rule, Terminal},
    matching::{Matched, Selection, Subject},
    money::{self, basis_points_of, divide, percent_of},
    number,
    portfolio::{Assignment, Constraint, Member, sha256},
};

/// `RepricingListingEvaluation`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Evaluation {
    pub listing_id: String,
    pub current_price_amount: String,
    pub target_price_amount: Option<String>,
    pub rule_index: usize,
    pub anchor: Option<AnchorTrace>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shipping_threshold_snap: Option<ShippingThresholdTrace>,
    pub exhausted_anchors: Vec<ExhaustedAnchor>,
    pub clamps: Clamps,
    pub tolerance: Adjustment,
    pub flags: Vec<Flag>,
    pub action: Action,
    pub skip_reason: Option<SkipReason>,
    /// The Portfolio Plan the listing belongs to, whether it was priced or held.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub portfolio_plan_id: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Action {
    UpdatePrice,
    Hold,
    Pause,
    NotifyOnly,
    NoReprice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum SkipReason {
    WithinTolerance,
    TerminalHold,
    NoWrapperRule,
    TerminalPause,
    TerminalNotifyOnly,
    CurrencyInputIncompleteOrMismatched,
    HopelessForecastHold,
}

/// The limits that moved a price.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Clamps {
    pub floor: bool,
    pub ceiling: bool,
    pub max_move: bool,
    /// In the JSON only when it did.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub evidence_floor: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Flag {
    BandBinding,
    FloorBinding,
    CeilingBinding,
    MaxMoveBinding,
    EvidenceFloorBinding,
}

impl Evaluation {
    /// A listing whose currencies do not agree, which is also where every other
    /// evaluation starts. Its current price stays as it was read.
    fn new(listing: &Listing, rule_index: usize, tolerance: Adjustment) -> Self {
        Self {
            listing_id: listing.listing_id.clone(),
            current_price_amount: listing.price_amount.clone(),
            target_price_amount: None,
            rule_index,
            anchor: None,
            shipping_threshold_snap: None,
            exhausted_anchors: Vec::new(),
            clamps: Clamps::default(),
            tolerance,
            flags: Vec::new(),
            action: Action::NoReprice,
            skip_reason: Some(SkipReason::CurrencyInputIncompleteOrMismatched),
            portfolio_plan_id: None,
        }
    }

    /// `traceFromEvaluation`.
    pub fn trace(&self, outcome: &str, skip_reason: Value, source: Option<&str>) -> Value {
        let mut trace = json!(self);
        if let Some(members) = trace.as_object_mut() {
            members.remove("tolerance");
            members.remove("action");
        }
        if let Some(source) = source {
            trace["marketSource"] = json!(source);
        }
        (trace["outcome"], trace["skipReason"]) = (json!(outcome), skip_reason);
        trace
    }

    fn stopped(self, action: Action, reason: SkipReason) -> Self {
        Self {
            action,
            skip_reason: Some(reason),
            ..self
        }
    }
}

/// A listing of a round. Its rule is matched when a plan or its evaluation first
/// needs it, so a round is refused for the same listing the TypeScript throws at.
pub(crate) struct Entry<'a> {
    subject: Subject<'a>,
    matched: OnceCell<Selection<'a>>,
}

/// Where a listing's chain comes to a portfolio goal, every anchor before it
/// being exhausted.
pub(crate) struct Reach<'a> {
    pub anchor_index: usize,
    pub goal: &'static Goal,
    pub parameters: &'a Map<String, Value>,
    pub currency: &'a str,
    pub member: Member<'a>,
}

/// A price that has passed every stage.
struct Priced {
    target: i128,
    clamps: Clamps,
    snap: Option<ShippingThresholdTrace>,
    /// Whether it is further from the current price than the tolerance.
    moves: bool,
}

impl<'a> Entry<'a> {
    pub(crate) fn new(subject: Subject<'a>) -> Self {
        Self {
            subject,
            matched: OnceCell::new(),
        }
    }

    pub(crate) fn listing(&self) -> &'a Listing {
        self.subject.listing
    }

    fn matched(&self) -> Result<&Selection<'a>> {
        let matched = match self.matched.get() {
            Some(matched) => matched,
            None => {
                let matched = self.subject.matched()?;
                self.matched.get_or_init(|| matched)
            }
        };
        Ok(matched)
    }

    /// `reachPortfolioAnchor`.
    pub(crate) fn reach(&self) -> Result<Option<Reach<'_>>> {
        let plans = |rule: &Rule| portfolio_anchor(&rule.directive.anchor_chain).is_some();
        if !self.listing().rules.iter().any(plans) {
            return Ok(None);
        }
        match self.matched()? {
            Selection::Rule(matched) => matched.reach(),
            _ => Ok(None),
        }
    }

    /// `evaluateRepricingListing`.
    pub(crate) fn evaluate(&self, assignment: Option<Assignment>) -> Result<Evaluation> {
        let evaluation = match self.matched()? {
            Selection::Rule(matched) => matched.evaluate(assignment)?,
            Selection::NoWrapperRule => {
                Evaluation::new(self.listing(), 0, Adjustment::Percent { percent: 0.0 })
                    .stopped(Action::Hold, SkipReason::NoWrapperRule)
            }
            Selection::IncompatibleCurrency => {
                let listing = self.listing();
                let tolerance = match listing.rules.first() {
                    Some(rule) => rule.directive.tolerance.clone(),
                    None => Adjustment::Percent { percent: 0.0 },
                };
                Evaluation::new(listing, 0, tolerance)
            }
        };
        Ok(Evaluation {
            portfolio_plan_id: assignment.map(|own| own.plan_id.to_owned()),
            ..evaluation
        })
    }
}

/// The first anchor of a chain whose goal plans a portfolio.
fn portfolio_anchor(chain: &[Anchor]) -> Option<(usize, &'static Goal, &Map<String, Value>)> {
    chain.iter().enumerate().find_map(|(index, anchor)| {
        let Anchor::CurveObjective {
            goal_id,
            goal_version,
            parameters,
        } = anchor
        else {
            return None;
        };
        let goal = Goal::find(goal_id, *goal_version).filter(|goal| goal.plans_a_portfolio())?;
        Some((index, goal, parameters))
    })
}

impl<'a> Matched<'a> {
    fn reach(&self) -> Result<Option<Reach<'_>>> {
        let chain = &self.directive.anchor_chain;
        let Some((anchor_index, goal, parameters)) = portfolio_anchor(chain) else {
            return Ok(None);
        };
        let earlier = self.resolve(&chain[..anchor_index], None)?;
        if earlier.found.is_some() || earlier.currency_failed() {
            return Ok(None);
        }
        let listing = self.subject.listing;
        let current = money::cents(&listing.price_amount)?;
        let evidence = self.evidence()?.map(|evidence| evidence.json(current));
        // Everything the stages after the anchor read, except the time.
        let identity = sha256(&json!({
            "ruleIndex": self.rule_index,
            "directive": self.directive.json(),
            "currentPriceAmount": money::amount(current)?,
            "costBasisAmount": listing.cost_basis_amount,
            "costBasisCurrencyCode": listing.cost_basis_amount.as_ref().map(|_| &self.currency),
            "guardrailEvidence": evidence,
        }));
        let apply = move |anchor| {
            Ok(match self.price(current, anchor, true)? {
                Some(priced) if priced.moves => priced.target,
                _ => current,
            })
        };
        Ok(Some(Reach {
            anchor_index,
            goal,
            parameters,
            currency: &self.currency,
            member: Member {
                listing_id: &listing.listing_id,
                current,
                curve: self.subject.fresh_curve(&self.currency).ok(),
                constraint: Some(Constraint {
                    identity,
                    apply: Box::new(apply),
                }),
            },
        }))
    }

    /// `evaluateMatchedListing`, of the matched rule.
    fn evaluate(&self, assignment: Option<Assignment>) -> Result<Evaluation> {
        let (listing, directive) = (self.subject.listing, self.directive);
        let resolved = self.resolve(&directive.anchor_chain, assignment)?;
        let currency_failed = resolved.currency_failed();
        let Resolved { found, exhausted } = resolved;
        let evaluation = Evaluation {
            exhausted_anchors: exhausted,
            ..Evaluation::new(listing, self.rule_index, directive.tolerance.clone())
        };
        if currency_failed {
            return Ok(evaluation);
        }
        let base = match (&found, &directive.terminal) {
            (Some(found), _) => money::cents(&found.trace.amount)?,
            (None, Terminal::FallbackPrice { amount }) => money::cents(amount)?,
            (None, Terminal::PriceAtFloor) => self.floor()?,
            (None, Terminal::Hold) => {
                return Ok(evaluation.stopped(Action::Hold, SkipReason::TerminalHold));
            }
            (None, Terminal::Pause) => {
                return Ok(evaluation.stopped(Action::Pause, SkipReason::TerminalPause));
            }
            (None, Terminal::NotifyOnly) => {
                return Ok(evaluation.stopped(Action::NotifyOnly, SkipReason::TerminalNotifyOnly));
            }
        };
        let current = money::cents(&listing.price_amount)?;
        let evaluation = Evaluation {
            current_price_amount: money::amount(current)?,
            ..evaluation
        };
        let by_goal = found.as_ref().is_some_and(|found| found.goal.is_some());
        let Some(priced) = self.price(current, base, by_goal)? else {
            return Ok(Evaluation {
                anchor: self.trace(found, current)?,
                ..evaluation.stopped(Action::Hold, SkipReason::HopelessForecastHold)
            });
        };
        let Priced {
            target,
            clamps,
            snap,
            moves,
        } = priced;
        let band_binding = found.as_ref().is_some_and(|found| found.band_binding);
        let flags = [
            (band_binding, Flag::BandBinding),
            (clamps.floor, Flag::FloorBinding),
            (clamps.ceiling, Flag::CeilingBinding),
            (clamps.max_move, Flag::MaxMoveBinding),
            (clamps.evidence_floor, Flag::EvidenceFloorBinding),
        ];
        let (action, skip_reason) = if moves {
            (Action::UpdatePrice, None)
        } else {
            (Action::Hold, Some(SkipReason::WithinTolerance))
        };
        Ok(Evaluation {
            target_price_amount: Some(money::amount(target)?),
            anchor: self.trace(found, target)?,
            shipping_threshold_snap: snap,
            clamps,
            flags: flags
                .into_iter()
                .filter_map(|(bound, flag)| bound.then_some(flag))
                .collect(),
            action,
            skip_reason,
            ..evaluation
        })
    }

    /// What the rule's guardrails read, when it has any.
    fn evidence(&self) -> Result<Option<&Evidence<'a>>> {
        let directive: &'a Directive = self.directive;
        if directive.guardrails.is_empty() {
            return Ok(None);
        }
        Ok(Some(match self.evidence.get() {
            Some(evidence) => evidence,
            None => {
                let evidence = Evidence::new(&directive.guardrails, self.subject, &self.currency)?;
                self.evidence.get_or_init(|| Box::new(evidence))
            }
        }))
    }

    /// `resolveRepricingFloorAmount`, in cents.
    fn floor(&self) -> Result<i128> {
        match (
            &self.directive.floor,
            &self.subject.listing.cost_basis_amount,
        ) {
            (Floor::Absolute { amount }, _) => money::cents(amount),
            (Floor::CostBasisPlusMargin { margin_percent, .. }, Some(cost)) => {
                let margin = money::margin(cost, number::round(margin_percent * 100.0))?;
                money::in_range(money::cents(cost)? + margin)
            }
            (
                Floor::CostBasisPlusMargin {
                    absolute_fallback_amount,
                    ..
                },
                None,
            ) => money::cents(absolute_fallback_amount),
        }
    }

    /// `evaluateTarget`: every stage after the anchor, from a base price. None
    /// keeps the current price, because the listing's forecast is hopeless.
    fn price(&self, current: i128, base: i128, by_goal: bool) -> Result<Option<Priced>> {
        let directive = self.directive;
        let evidence = self.evidence()?;
        if let Some(evidence) = evidence
            && evidence.holds(by_goal)?
        {
            return Ok(None);
        }
        let mut target = rounded(offset(base, &directive.offset)?, &directive.rounding)?;
        let floor = self.floor()?;
        let ceiling = match &directive.ceiling {
            None => None,
            Some(Adjustment::Absolute { amount }) => Some(money::cents(amount)?),
            Some(Adjustment::Percent { percent }) => Some(base + percent_of(base, *percent)?),
        };

        // The move limit binds the proposal first, and a guardrail may raise it
        // again. The rule's own floor and ceiling come last, so no stage before
        // them escapes them.
        let mut clamps = Clamps::default();
        let mut lowest_move = 0;
        if let Some(percent) = directive.max_move_percent {
            let most = percent_of(current, percent)?;
            lowest_move = current - most;
            let bounded = target.min(current + most).max(lowest_move);
            clamps.max_move = bounded != target;
            target = bounded;
        }
        let raised = |target| match evidence {
            Some(evidence) => evidence.raised(target),
            None => Ok(None),
        };
        if let Some(raised) = raised(target)? {
            target = raised;
            clamps.evidence_floor = true;
        }
        if target < floor {
            target = floor;
            clamps.floor = true;
        }
        if let Some(ceiling) = ceiling.filter(|ceiling| target > *ceiling) {
            target = ceiling;
            clamps.ceiling = true;
        }

        let mut snap = match evidence {
            Some(evidence) => evidence.compared(target)?,
            None => None,
        };
        if let Some(trace) = &mut snap
            && trace.outcome == SnapOutcome::Snapped
        {
            let candidate = money::cents(&trace.candidate_price_amount)?;
            if raised(candidate)?.is_some()
                || candidate < floor
                || candidate < lowest_move
                || ceiling.is_some_and(|ceiling| candidate > ceiling)
            {
                trace.outcome = SnapOutcome::Floor;
                trace.reason = SnapReason::HardLimit;
            } else {
                target = candidate;
            }
        }

        let tolerance = match &directive.tolerance {
            Adjustment::Absolute { amount } => money::cents(amount)?,
            Adjustment::Percent { percent } => percent_of(current, *percent)?,
        };
        Ok(Some(Priced {
            target: money::in_range(target)?,
            clamps,
            snap,
            moves: (target - current).abs() > tolerance,
        }))
    }

    /// The trace of the anchor, with its goal read back at the final price.
    fn trace(&self, found: Option<Found>, price: i128) -> Result<Option<AnchorTrace>> {
        let Some(Found { trace, goal, .. }) = found else {
            return Ok(None);
        };
        let curve = self.subject.curve;
        let views = curve.and_then(|curve| Some((curve.served.version, curve.views.as_ref()?)));
        let goal = match goal.zip(views) {
            Some((goal, (curve_version, views))) => {
                let price = price as f64 / 100.0;
                let read_back = views.read_back(price);
                let terms = self.subject.economics().map(|(_, terms)| terms);
                let unprofitable = match terms.filter(|_| goal.requires_economics) {
                    Some(terms) => net_proceeds(price, terms)? <= 0.0,
                    None => false,
                };
                Some(GoalTrace {
                    goal_id: goal.id,
                    goal_version: goal.version,
                    curve_version,
                    equivalent_percentile: read_back.equivalent_percentile,
                    forecast_median_sell_days: read_back.forecast.median_sell_days,
                    forecast_status: read_back.forecast.status,
                    unprofitable,
                })
            }
            None => None,
        };
        Ok(Some(AnchorTrace { goal, ..trace }))
    }
}

/// `applyOffset`.
fn offset(anchor: i128, offset: &Adjustment) -> Result<i128> {
    let moved = match offset {
        Adjustment::Absolute { amount } => anchor + money::signed_cents(amount)?,
        Adjustment::Percent { percent } => {
            let basis_points = number::round(percent * 100.0);
            let distance = basis_points_of(anchor, basis_points.abs())?;
            if basis_points < 0.0 {
                anchor - distance
            } else {
                anchor + distance
            }
        }
    };
    Ok(moved.max(0))
}

/// `applyRounding`.
fn rounded(target: i128, rounding: &Rounding) -> Result<i128> {
    Ok(match rounding {
        Rounding::None => target,
        Rounding::Charm if target < 99 => 99,
        Rounding::Charm => (target + 1) / 100 * 100 - 1,
        Rounding::Increment { increment_amount } => {
            let increment = money::cents(increment_amount)?;
            divide(target, increment, money::Rounding::Nearest)? * increment
        }
    })
}
