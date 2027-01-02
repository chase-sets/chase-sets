//! What a provider may be asked, and how a refused attempt goes on: the
//! `channels.outbound-operation-budget` policy (`domain/policy.ts`) over the
//! budgets compiled into the worker (`ebay-publication/domain/profile.ts`),
//! and `resolveInlineRejectionDisposition` (`domain/rejection.ts`).
use crate::safe_integer;
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub const POLICY_KEY: &str = "channels.outbound-operation-budget";

/// `OutboundOperationBudget`. Every member is a whole number of requests,
/// attempts or milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    pub max_requests_per_window: i64,
    pub window_ms: i64,
    pub max_in_flight_per_connection: i64,
    pub max_attempts: i64,
    pub base_backoff_ms: i64,
    pub max_backoff_ms: i64,
}

/// `OUTBOUND_OPERATION_BUDGET_FALLBACK`.
pub const FALLBACK: Budget = Budget {
    max_requests_per_window: 60,
    window_ms: 60_000,
    max_in_flight_per_connection: 4,
    max_attempts: 5,
    base_backoff_ms: 1_000,
    max_backoff_ms: 300_000,
};

/// `ebayOutboundBudgets`, the same for both environments.
pub const EBAY: Budget = Budget {
    max_requests_per_window: 600,
    window_ms: 60_000,
    max_in_flight_per_connection: 8,
    max_attempts: 50,
    base_backoff_ms: 30_000,
    max_backoff_ms: 600_000,
};

/// The budget compiled into the worker for `<providerKey>:<environment>`.
pub fn compiled(provider: &str, environment: &str) -> Budget {
    match (provider, environment) {
        ("ebay", "sandbox" | "production") => EBAY,
        _ => FALLBACK,
    }
}

/// One provider's `OutboundOperationBudgetOverride`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Override {
    pub max_requests_per_window: Option<i64>,
    pub window_ms: Option<i64>,
    pub max_in_flight_per_connection: Option<i64>,
    pub max_attempts: Option<i64>,
    pub base_backoff_ms: Option<i64>,
    pub max_backoff_ms: Option<i64>,
    pub disabled: Option<bool>,
}

/// `OutboundOperationBudgetPolicyValue`.
#[derive(Debug, Clone, PartialEq)]
pub struct Policy {
    pub incident_multiplier: f64,
    pub providers: BTreeMap<String, Override>,
}

impl Default for Policy {
    /// `OUTBOUND_OPERATION_BUDGET_POLICY_FALLBACK`, which stands while no
    /// document is active.
    fn default() -> Self {
        Self {
            incident_multiplier: 1.0,
            providers: BTreeMap::new(),
        }
    }
}

/// `decodeOutboundOperationBudgetPolicy`. None where it throws, which makes
/// `resolvePolicy` throw, and the incumbent's pass with it before it claims
/// anything.
pub fn decode(raw: &Value) -> Option<Policy> {
    let record = closed(raw, &["incidentMultiplier", "providers"])?;
    let incident_multiplier = record.get("incidentMultiplier").and_then(Value::as_f64);
    let incident_multiplier =
        incident_multiplier.filter(|m| m.is_finite() && (0.1..=10.0).contains(m))?;
    let providers = record.get("providers")?.as_object()?;
    let mut decoded = BTreeMap::new();
    for (identity, candidate) in providers {
        if !identity_key(identity) {
            return None;
        }
        let keys = [
            "maxRequestsPerWindow",
            "windowMs",
            "maxInFlightPerConnection",
            "maxAttempts",
            "baseBackoffMs",
            "maxBackoffMs",
            "disabled",
        ];
        let entry = closed(candidate, &keys)?;
        let member = |name: &str, low: i64, high: i64| -> Option<Option<i64>> {
            match entry.get(name) {
                None => Some(None),
                Some(value) => safe_integer(value)
                    .filter(|n| (low..=high).contains(n))
                    .map(Some),
            }
        };
        let disabled = match entry.get("disabled") {
            None => None,
            Some(Value::Bool(flag)) => Some(*flag),
            Some(_) => return None,
        };
        let value = Override {
            max_requests_per_window: member("maxRequestsPerWindow", 1, 1_000_000)?,
            window_ms: member("windowMs", 1_000, 86_400_000)?,
            max_in_flight_per_connection: member("maxInFlightPerConnection", 1, 1_000)?,
            max_attempts: member("maxAttempts", 1, 50)?,
            base_backoff_ms: member("baseBackoffMs", 1, 86_400_000)?,
            max_backoff_ms: member("maxBackoffMs", 1, 86_400_000)?,
            disabled,
        };
        let base = value.base_backoff_ms.unwrap_or(FALLBACK.base_backoff_ms);
        if value.max_backoff_ms.unwrap_or(FALLBACK.max_backoff_ms) < base {
            return None;
        }
        decoded.insert(identity.clone(), value);
    }
    Some(Policy {
        incident_multiplier,
        providers: decoded,
    })
}

/// `closedRecord`: an object with no other member. A listed member may be absent.
fn closed<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Map<String, Value>> {
    let record = value.as_object()?;
    record
        .keys()
        .all(|key| keys.contains(&key.as_str()))
        .then_some(record)
}

/// `/^[a-z][a-z0-9-]{0,99}:(sandbox|production)$/`.
pub fn identity_key(key: &str) -> bool {
    let Some((provider, environment)) = key.split_once(':') else {
        return false;
    };
    let mut bytes = provider.bytes();
    matches!(environment, "sandbox" | "production")
        && bytes.next().is_some_and(|b| b.is_ascii_lowercase())
        && provider.len() <= 100
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// `resolveOutboundOperationBudget` for one provider identity.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Resolved {
    pub disabled: bool,
    pub budget: Budget,
    pub incident_multiplier: f64,
}

pub fn resolve(policy: &Policy, provider: &str, environment: &str) -> Resolved {
    let compiled = compiled(provider, environment);
    let found = policy.providers.get(&format!("{provider}:{environment}"));
    let over = found.copied().unwrap_or_default();
    Resolved {
        disabled: over.disabled.unwrap_or(false),
        budget: Budget {
            max_requests_per_window: over
                .max_requests_per_window
                .unwrap_or(compiled.max_requests_per_window),
            window_ms: over.window_ms.unwrap_or(compiled.window_ms),
            max_in_flight_per_connection: over
                .max_in_flight_per_connection
                .unwrap_or(compiled.max_in_flight_per_connection),
            max_attempts: over.max_attempts.unwrap_or(compiled.max_attempts),
            base_backoff_ms: over.base_backoff_ms.unwrap_or(compiled.base_backoff_ms),
            max_backoff_ms: over.max_backoff_ms.unwrap_or(compiled.max_backoff_ms),
        },
        incident_multiplier: policy.incident_multiplier,
    }
}

impl Resolved {
    /// The requests a window still admits for this provider, as the claim
    /// computes it: `max(1, floor(max / (incidentMultiplier * divisor)))`.
    pub fn effective_max(&self, adaptive_divisor: i64) -> i64 {
        let denominator = self.incident_multiplier * adaptive_divisor as f64;
        let share = (self.budget.max_requests_per_window as f64 / denominator).floor();
        if share.is_nan() || share < 1.0 {
            1
        } else if share >= i64::MAX as f64 {
            i64::MAX
        } else {
            share as i64
        }
    }
}

/// `channelPublicationRejectionCodes`.
pub const REJECTION_CODES: [&str; 6] = [
    "validation",
    "authorization",
    "rate-limited",
    "provider-unavailable",
    "conflict",
    "not-found",
];

/// `InlineRejectionDisposition`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Disposition {
    /// Pending again after this many milliseconds.
    Retry { delay_ms: i64 },
    /// Failed for this reason.
    Terminal(&'static str),
    /// Failed as `outcome-unknown`.
    Indeterminate,
}

/// `resolveInlineRejectionDisposition`. `attempts` is the locked row's count,
/// which the claim already raised for this attempt.
pub fn disposition(code: &str, attempts: i64, budget: &Budget) -> Disposition {
    match code {
        "rate-limited" | "provider-unavailable" => {
            if attempts >= budget.max_attempts {
                return Disposition::Terminal("attempts-exhausted");
            }
            Disposition::Retry {
                delay_ms: backoff(attempts, budget),
            }
        }
        "validation" => Disposition::Terminal("validation"),
        "authorization" => Disposition::Terminal("authorization"),
        "conflict" => Disposition::Terminal("conflict"),
        "not-found" => Disposition::Terminal("not-found"),
        _ => Disposition::Indeterminate,
    }
}

/// `Math.min(maxBackoffMs, baseBackoffMs * 2 ** Math.min(attemptCount, 10))`,
/// truncated as `new Date` takes it. A count below zero halves the base, as
/// a negative power of two does there.
pub fn backoff(attempts: i64, budget: &Budget) -> i64 {
    let power = 2f64.powi(attempts.clamp(-1_074, 10) as i32);
    let delay = (budget.max_backoff_ms as f64).min(budget.base_backoff_ms as f64 * power);
    delay.trunc() as i64
}

/// The provider's rate state after `count` successes in a row:
/// `recordSuccessfulRateBatch`, which equals `recordRateResult` once per
/// success. `(divisor, consecutive successes)`.
pub fn after_successes(divisor: i64, successes: i64, count: i64, threshold: i64) -> (i64, i64) {
    let total = successes + count;
    let halvings = total / threshold;
    let divisor = if halvings >= 63 {
        0
    } else {
        divisor >> halvings
    };
    (divisor.max(1), total % threshold)
}
