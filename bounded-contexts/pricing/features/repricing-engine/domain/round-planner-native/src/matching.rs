//! The rule of its policy that prices a listing, from `matchRepricingRule`.

use std::cell::OnceCell;

use crate::{
    Refusal, Result,
    curve::Curve,
    guardrails::Evidence,
    input::{
        Ask, Condition, Directive, Document, Economics, Grading, Listing, PricingMode, Rule, Terms,
    },
    js,
    market::{InputState, Market, milliseconds, without_outliers},
    money, number,
};

/// A listing and the evidence its round has for it.
#[derive(Clone, Copy)]
pub(crate) struct Subject<'a> {
    pub listing: &'a Listing,
    pub market: &'a Market<'a>,
    pub curve: Option<&'a Curve<'a>>,
}

/// A listing and the rule that prices it.
pub(crate) struct Matched<'a> {
    pub subject: Subject<'a>,
    /// The currency of its price, its cost and every rule of its policy.
    pub currency: String,
    pub rule_index: usize,
    pub directive: &'a Document<Directive>,
    /// Other sellers' hard asks in that currency, less the outliers.
    pub hard_asks: Vec<&'a Ask>,
    /// What the rule's guardrails read, once a price reaches them.
    pub evidence: OnceCell<Box<Evidence<'a>>>,
}

pub(crate) enum Selection<'a> {
    IncompatibleCurrency,
    NoWrapperRule,
    Rule(Matched<'a>),
}

impl<'a> Subject<'a> {
    /// The first matching rule, or the reason no rule can price this listing.
    pub(crate) fn matched(self) -> Result<Selection<'a>> {
        let Self {
            listing, market, ..
        } = self;
        let code = |code: &Option<String>| {
            let code = code.as_deref()?;
            Some(js::trim(code).to_uppercase())
        };
        let currency = code(&listing.price_currency_code).unwrap_or_default();
        let of_cost = listing.cost_basis_amount.as_ref().and(Some(&currency));
        let agrees = |rule: &Rule| code(&rule.directive.currency_code).as_ref() == Some(&currency);
        if currency.len() != 3
            || !currency.bytes().all(|byte| byte.is_ascii_uppercase())
            || listing.listing_version == 0
            || code(&listing.cost_basis_currency_code).as_ref() != of_cost
            || !listing.rules.iter().all(agrees)
        {
            return Ok(Selection::IncompatibleCurrency);
        }

        let hard_asks = market
            .asks
            .iter()
            .filter(|ask| ask.pricing_mode == PricingMode::Hard && self.competes(ask, &currency))
            .collect();
        let estimate = market
            .estimate
            .filter(|estimate| estimate.currency == Some(&currency))
            .and_then(|estimate| money::try_cents(estimate.amount));
        let hard_asks = without_outliers(
            hard_asks,
            |ask| money::cents(&ask.amount),
            estimate,
            market.outlier_ratio,
        )?;
        // Only an explicit condition can opt a wrapped copy into a rule, never the default.
        let wrapped = listing.grading == Some(Grading::SealedWrapper);
        let mut matched = None;
        for (index, rule) in listing.rules.iter().enumerate() {
            let explicit = |c: &Condition| matches!(c, Condition::ItemGrading { .. });
            if (!wrapped || rule.conditions.iter().any(explicit))
                && self.meets(&rule.conditions, hard_asks.len())?
            {
                matched = Some(index);
                break;
            }
        }
        if wrapped && matched.is_none() {
            return Ok(Selection::NoWrapperRule);
        }
        let rule_index = matched
            .or_else(|| listing.rules.len().checked_sub(1))
            .ok_or_else(|| {
                Refusal::thrown("Repricing policy must include an unconditional default rule.")
            })?;
        Ok(Selection::Rule(Matched {
            subject: self,
            currency,
            rule_index,
            directive: &listing.rules[rule_index].directive,
            hard_asks,
            evidence: OnceCell::new(),
        }))
    }

    /// Whether an ask is another seller's, in a currency.
    pub(crate) fn competes(&self, ask: &Ask, currency: &str) -> bool {
        ask.seller_account_id != self.listing.seller_account_id
            && ask.currency_code.as_deref() == Some(currency)
    }

    /// The curve, when it is fresh and in a currency.
    pub(crate) fn fresh_curve(&self, currency: &str) -> Result<&'a Curve<'a>, InputState> {
        let quote = self
            .curve
            .map(|curve| (curve.served.currency_code.as_deref(), curve.fresh_until));
        match (self.curve, self.market.evidence_state(quote, currency)) {
            (Some(curve), InputState::Present) => Ok(curve),
            (_, state) => Err(state),
        }
    }

    /// The listing's Economics, when they resolved.
    pub(crate) fn economics(&self) -> Option<(&'a Document<Economics>, &'a Terms)> {
        let economics = self.listing.economics.as_ref()?;
        match &**economics {
            Economics::Resolved(terms) => Some((economics, terms)),
            Economics::Unavailable => None,
        }
    }

    fn meets(&self, conditions: &[Condition], competing: usize) -> Result<bool> {
        for condition in conditions {
            if !self.holds(condition, competing)? {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// `conditionMatches`.
    fn holds(&self, condition: &Condition, competing: usize) -> Result<bool> {
        let Self {
            listing, market, ..
        } = self;
        Ok(match condition {
            Condition::Category { category_id } => listing.category_ids.contains(category_id),
            Condition::ItemGrading { grading } => grading.is_some() && listing.grading == *grading,
            Condition::QuantityAtLeast { quantity } => listing.quantity_cap as f64 >= *quantity,
            Condition::ListingAgeAtLeast { days } => match &listing.created_at {
                Some(created) => market.captured_at - number::date(created)? >= milliseconds(*days),
                None => false,
            },
            Condition::CostBasisPresent => listing.cost_basis_amount.is_some(),
            Condition::CostBasisAbsent => listing.cost_basis_amount.is_none(),
            Condition::CompetingListingCountAtLeast { count } => competing as f64 >= *count,
            Condition::ScheduleWindow {
                days_of_week,
                start_time,
                end_time,
            } => in_window(market.captured_at, days_of_week, start_time, end_time),
        })
    }
}

/// `scheduleWindowMatches`: whether a time is in a weekly UTC window. One that
/// ends before it starts runs past midnight, into a day it must also name.
pub(crate) fn in_window(at: f64, days: &[f64], start: &str, end: &str) -> bool {
    if at.is_nan() {
        return false;
    }
    let minutes = (at / 60_000.0).floor() as i64;
    // The epoch was a Thursday.
    let weekday = (minutes.div_euclid(1_440) + 4).rem_euclid(7);
    let minute = minutes.rem_euclid(1_440);
    let time = format!("{:02}:{:02}", minute / 60, minute % 60);
    let (started, open) = (time.as_str() >= start, time.as_str() < end);
    let inside = if start <= end {
        started && open
    } else {
        started || open
    };
    inside && days.contains(&(weekday as f64))
}
