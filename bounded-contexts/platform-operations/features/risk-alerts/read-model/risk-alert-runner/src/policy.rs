//! `resolvePolicy(riskAlertThresholdPolicy)` at the current instant, over the
//! context's active policy document rows, read in the group's transaction,
//! and `resolveRiskAlertThresholdPolicy`'s fallback to the compiled default.

use chase_sets_projection_runner::js;
use serde_json::Value;

pub const POLICY_KEY: &str = "platform-operations.risk-alert-thresholds";

/// `listActivePolicyDocuments`' candidates in its order. Only the value and
/// the window are read.
pub const ACTIVE_SQL: &str = "SELECT value, effective_from, effective_until
       FROM platform_policy_documents
      WHERE policy_key = $1
        AND status = 'active'
      ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// `RiskAlertThresholdPolicyValue`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thresholds {
    pub chargeback_lookback_days: i64,
    pub chargeback_min_count: i64,
    pub chargeback_min_rate_bps: i64,
    pub new_seller_age_days: i64,
    pub new_seller_listing_window_hours: i64,
    pub new_seller_listing_value_24h_cents: i64,
    pub new_seller_listing_value_currency_code: String,
    pub review_window_hours: i64,
    pub review_24h_count: i64,
    pub median_reviewer_age_days: i64,
    pub young_buyer_age_days: i64,
    pub young_buyer_spend_window_hours: i64,
    pub young_buyer_spend_24h_cents: i64,
}

/// `RISK_ALERT_THRESHOLD_LAUNCH_POLICY_VALUE`.
impl Default for Thresholds {
    fn default() -> Self {
        Self {
            chargeback_lookback_days: 30,
            chargeback_min_count: 2,
            chargeback_min_rate_bps: 200,
            new_seller_age_days: 30,
            new_seller_listing_window_hours: 24,
            new_seller_listing_value_24h_cents: 250_000,
            new_seller_listing_value_currency_code: "USD".to_owned(),
            review_window_hours: 24,
            review_24h_count: 5,
            median_reviewer_age_days: 7,
            young_buyer_age_days: 7,
            young_buyer_spend_window_hours: 24,
            young_buyer_spend_24h_cents: 200_000,
        }
    }
}

/// A policy this port cannot resolve as the incumbent does: a coercion or a
/// window bound it does not reproduce. The member stalls.
#[derive(Debug, PartialEq, Eq)]
pub struct Unread;

/// One active candidate: its value and `Date.parse` of each window bound,
/// `None` for a bound this port does not render.
pub struct Candidate {
    pub value: Value,
    pub from_ms: Option<i64>,
    pub until_ms: Option<Option<i64>>,
}

/// `pickEffectiveCandidate` then `decodeRiskAlertThresholdPolicyValue`. The
/// default stands when no candidate covers `at_ms` and when the decode throws,
/// which the incumbent catches.
pub fn resolve(candidates: &[Candidate], at_ms: i64) -> Result<Thresholds, Unread> {
    for candidate in candidates {
        let (Some(from), Some(until)) = (candidate.from_ms, candidate.until_ms) else {
            return Err(Unread);
        };
        if from <= at_ms && until.is_none_or(|until| at_ms < until) {
            return decode(&candidate.value).map(Option::unwrap_or_default);
        }
    }
    Ok(Thresholds::default())
}

/// `[field, min, max]` of each `normalizeIntegerField` call.
pub const INTEGERS: [(&str, i64, i64); 12] = [
    ("chargebackLookbackDays", 1, 180),
    ("chargebackMinCount", 1, 100_000),
    ("chargebackMinRateBps", 1, 10_000),
    ("newSellerAgeDays", 1, 180),
    ("newSellerListingWindowHours", 1, 168),
    ("newSellerListingValue24hCents", 0, 100_000_000),
    ("reviewWindowHours", 1, 168),
    ("review24hCount", 1, 100_000),
    ("medianReviewerAgeDays", 1, 180),
    ("youngBuyerAgeDays", 1, 180),
    ("youngBuyerSpendWindowHours", 1, 168),
    ("youngBuyerSpend24hCents", 0, 100_000_000),
];
const CURRENCY: &str = "newSellerListingValueCurrencyCode";

/// `decodeRiskAlertThresholdPolicyValue`: `None` when it throws. A throw
/// anywhere is the default, whichever field raised it, so it decides over a
/// field this port cannot coerce.
pub fn decode(raw: &Value) -> Result<Option<Thresholds>, Unread> {
    let Value::Object(record) = raw else {
        return Ok(None);
    };
    let known = |key: &String| key == CURRENCY || INTEGERS.iter().any(|(name, ..)| name == key);
    if !record.keys().all(known) {
        return Ok(None);
    }
    let Some(Value::String(currency)) = record.get(CURRENCY) else {
        return Ok(None);
    };
    let Some(currency) = currency_code(currency) else {
        return Ok(None);
    };
    let mut integers = [0; INTEGERS.len()];
    let mut unread = false;
    for (slot, (name, min, max)) in integers.iter_mut().zip(INTEGERS) {
        match number(record.get(name)) {
            Ok(Some(n)) if n.fract() == 0.0 && (min as f64..=max as f64).contains(&n) => {
                *slot = n as i64;
            }
            Ok(_) => return Ok(None),
            Err(Unread) => unread = true,
        }
    }
    if unread {
        return Err(Unread);
    }
    let [
        chargeback_lookback_days,
        chargeback_min_count,
        chargeback_min_rate_bps,
        new_seller_age_days,
        new_seller_listing_window_hours,
        new_seller_listing_value_24h_cents,
        review_window_hours,
        review_24h_count,
        median_reviewer_age_days,
        young_buyer_age_days,
        young_buyer_spend_window_hours,
        young_buyer_spend_24h_cents,
    ] = integers;
    Ok(Some(Thresholds {
        chargeback_lookback_days,
        chargeback_min_count,
        chargeback_min_rate_bps,
        new_seller_age_days,
        new_seller_listing_window_hours,
        new_seller_listing_value_24h_cents,
        new_seller_listing_value_currency_code: currency,
        review_window_hours,
        review_24h_count,
        median_reviewer_age_days,
        young_buyer_age_days,
        young_buyer_spend_window_hours,
        young_buyer_spend_24h_cents,
    }))
}

/// `Number(value)`: `None` for NaN. A string or an array, whose coercion is
/// not reproduced, is unread.
fn number(value: Option<&Value>) -> Result<Option<f64>, Unread> {
    Ok(match value {
        None | Some(Value::Object(_)) => None,
        Some(Value::Null) => Some(0.0),
        Some(Value::Bool(b)) => Some(f64::from(u8::from(*b))),
        Some(Value::Number(n)) => Some(n.as_f64().ok_or(Unread)?),
        Some(Value::String(_) | Value::Array(_)) => return Err(Unread),
    })
}

/// `value.trim().toUpperCase()` when it is `/^[A-Z]{3}$/`.
pub fn currency_code(value: &str) -> Option<String> {
    let code = js::trim(value).to_uppercase();
    (code.len() == 3 && code.bytes().all(|b| b.is_ascii_uppercase())).then_some(code)
}
