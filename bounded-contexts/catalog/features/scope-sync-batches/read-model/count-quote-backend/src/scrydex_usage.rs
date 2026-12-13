//! Decode a successful Scrydex usage observation without retaining its
//! payload, account identifiers, or daily rows. This is not send authority.

use serde_json::Value;

use crate::{current_count::trim, schema::instant_millis};

const MAX_SAFE_CREDITS: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScrydexCreditState {
    Unknown,
    Exhausted,
    Low,
    Available,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrydexBillingPeriod {
    pub starts_at_ms: i64,
    pub ends_at_ms: i64,
    pub overage_credits_consumed: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RedactedScrydexUsage {
    pub total_credits: Option<u64>,
    pub remaining_credits: Option<u64>,
    pub used_credits: Option<u64>,
    pub overage_credits_consumed: Option<u64>,
    pub billing_period: Option<ScrydexBillingPeriod>,
}

impl RedactedScrydexUsage {
    /// The incumbent obtains balances only inside the observed period. The
    /// checked time is supplied by the caller, never by the response.
    pub fn from_success(body: &Value, checked_at_ms: i64) -> Self {
        let data = &body["data"];
        let Some(start) = data["period_start"].as_str().and_then(period_instant) else {
            return Self::default();
        };
        let Some(end) = data["period_end"].as_str().and_then(period_instant) else {
            return Self::default();
        };
        if !(start.ms <= checked_at_ms && checked_at_ms < end.ms) {
            return Self::default();
        }
        let remaining_credits = credits(&data["credits_remaining"]);
        let used_credits = credits(&data["total_credits_consumed"]);
        let overage_credits_consumed = credits(&data["overage_credits_consumed"]);
        let total_credits = match (used_credits, remaining_credits, overage_credits_consumed) {
            (Some(used), Some(remaining), Some(0)) => {
                Some(used + remaining).filter(|&total| total <= MAX_SAFE_CREDITS)
            }
            _ => None,
        };
        Self {
            total_credits,
            remaining_credits,
            used_credits,
            overage_credits_consumed,
            billing_period: match overage_credits_consumed {
                Some(overage) if start.billing_iso && end.billing_iso => {
                    Some(ScrydexBillingPeriod {
                        starts_at_ms: start.ms,
                        ends_at_ms: end.ms,
                        overage_credits_consumed: overage,
                    })
                }
                _ => None,
            },
        }
    }

    pub fn credit_state(self) -> ScrydexCreditState {
        match (self.remaining_credits, self.total_credits) {
            (None, _) => ScrydexCreditState::Unknown,
            (Some(0), _) => ScrydexCreditState::Exhausted,
            // Use the same IEEE-754 division and inclusive threshold as JS.
            (Some(remaining), Some(total))
                if total > 0 && remaining as f64 / total as f64 <= 0.1 =>
            {
                ScrydexCreditState::Low
            }
            _ => ScrydexCreditState::Available,
        }
    }
}

fn credits(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    (number >= 0.0 && number <= MAX_SAFE_CREDITS as f64 && number.fract() == 0.0)
        .then_some(number as u64)
}

struct PeriodInstant {
    ms: i64,
    billing_iso: bool,
}

fn period_instant(raw: &str) -> Option<PeriodInstant> {
    // Reuse the retained ledger's ISO calendar and offset validation. Do not
    // derive accounting evidence from the runtime's locale/timestamp guesses.
    let value = trim(raw);
    if !value.is_ascii() {
        return None;
    }
    let parsed = |ms: i64, iso: bool| PeriodInstant {
        ms,
        billing_iso: iso && value == raw,
    };
    if let Some(ms) = instant_millis(value) {
        return Some(parsed(ms, true));
    }
    match value.len() {
        // Date-only was usable for comparison in the incumbent, but never
        // qualifies for the billing-period evidence it passes to admission.
        10 => instant_millis(&format!("{value}T00:00:00Z")).map(|ms| parsed(ms, false)),
        22 if matches!(&value[16..17], "+" | "-") => {
            instant_millis(&format!("{}:00{}", &value[..16], &value[16..]))
                .map(|ms| parsed(ms, false))
        }
        17 if value.ends_with('Z') => {
            instant_millis(&format!("{}:00Z", &value[..16])).map(|ms| parsed(ms, false))
        }
        _ => None,
    }
}
