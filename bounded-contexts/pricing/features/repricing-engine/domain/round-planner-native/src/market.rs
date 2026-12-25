//! The evidence every listing of a round shares.

use serde::Serialize;

use crate::{
    Refusal, Result,
    input::{Ask, Policy, Round},
    money::{self, Rounding, divide, times},
    number,
};

/// The latest time a JavaScript `Date` holds, in milliseconds.
const LAST_DATE: f64 = 8.64e15;

/// `RepricingInputState`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum InputState {
    Present,
    Stale,
    Absent,
    CurrencyIncomplete,
    CurrencyMismatch,
}

/// An amount of evidence, its currency and how long it is fresh.
#[derive(Clone, Copy)]
pub(crate) struct Quote<'a> {
    pub amount: &'a str,
    pub currency: Option<&'a str>,
    pub fresh_until: f64,
}

pub(crate) struct Market<'a> {
    pub captured_at: f64,
    pub outlier_ratio: f64,
    pub estimate: Option<Quote<'a>>,
    pub last_sold: Option<Quote<'a>>,
    pub asks: &'a [Ask],
}

impl<'a> Market<'a> {
    pub(crate) fn new(round: &'a Round, captured_at: &str, policy: &Policy) -> Result<Self> {
        let last_sold = match &round.last_sold {
            Some(sold) => {
                let until =
                    number::date(&sold.sold_at)? + milliseconds(policy.last_sold_fresh_for_days);
                if until.is_nan() || until.abs() > LAST_DATE {
                    return Err(Refusal::thrown("Invalid time value"));
                }
                Some(Quote {
                    amount: &sold.amount,
                    currency: sold.currency_code.as_deref(),
                    fresh_until: until.trunc(),
                })
            }
            None => None,
        };
        let estimate = match &round.market_estimate {
            Some(estimate) => Some(Quote {
                amount: &estimate.amount,
                currency: estimate.currency_code.as_deref(),
                fresh_until: number::date(&estimate.fresh_until)?,
            }),
            None => None,
        };
        Ok(Self {
            captured_at: number::date(captured_at)?,
            outlier_ratio: policy.hard_ask_outlier_price_ratio,
            estimate,
            last_sold,
            asks: &round.competing_asks,
        })
    }

    /// Whether an anchor may take a quote's amount. Only a time that has passed
    /// is stale, so one that cannot be read is not.
    pub(crate) fn anchor_state(&self, quote: Option<Quote>, currency: &str) -> InputState {
        let Some(quote) = quote else {
            return InputState::Absent;
        };
        match quote.currency {
            None | Some("") => InputState::CurrencyIncomplete,
            Some(code) if code != currency => InputState::CurrencyMismatch,
            Some(_) if quote.fresh_until < self.captured_at => InputState::Stale,
            Some(_) => InputState::Present,
        }
    }

    /// `evidenceState`, of a currency in either case and a time that must be
    /// read to be fresh.
    pub(crate) fn evidence_state(
        &self,
        evidence: Option<(Option<&str>, f64)>,
        currency: &str,
    ) -> InputState {
        let Some((code, fresh_until)) = evidence else {
            return InputState::Absent;
        };
        match code {
            None | Some("") => InputState::CurrencyIncomplete,
            Some(code) if code.to_uppercase() != currency => InputState::CurrencyMismatch,
            Some(_) if fresh_until >= self.captured_at => InputState::Present,
            Some(_) => InputState::Stale,
        }
    }
}

/// `days * 24 * 60 * 60 * 1_000`, in that order.
pub(crate) fn milliseconds(days: f64) -> f64 {
    days * 24.0 * 60.0 * 60.0 * 1_000.0
}

/// `filterCompetingAskOutliers`: the asks near the market estimate, or near
/// their own median when there is none. All of them when none is near.
pub(crate) fn without_outliers<T: Copy>(
    asks: Vec<T>,
    cents: impl Fn(T) -> Result<i128>,
    estimate: Option<i128>,
    ratio: f64,
) -> Result<Vec<T>> {
    if asks.len() < 2 {
        return Ok(asks);
    }
    let amounts = asks
        .iter()
        .map(|ask| cents(*ask))
        .collect::<Result<Vec<_>>>()?;
    let mut ordered = amounts.clone();
    ordered.sort_unstable();
    let middle = ordered.len() / 2;
    let median = if ordered.len() % 2 == 1 {
        ordered[middle]
    } else {
        divide(ordered[middle - 1] + ordered[middle], 2, Rounding::Nearest)?
    };
    let core = estimate.unwrap_or(median);
    let hundredths = money::big(number::round(ratio * 100.0))?;
    let lower = divide(times(core, 100)?, hundredths, Rounding::Nearest)?;
    let upper = divide(times(core, hundredths)?, 100, Rounding::Nearest)?;
    let near: Vec<T> = asks
        .iter()
        .zip(&amounts)
        .filter(|(_, amount)| (lower..=upper).contains(*amount))
        .map(|(ask, _)| *ask)
        .collect();
    Ok(if near.is_empty() { asks } else { near })
}
