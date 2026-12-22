//! `resolvePolicy(repricingEnginePolicy)` at the current instant, over the
//! context's active policy document rows, read fresh in the fact's transaction.
//! Only `productRoundCooldownMinutes` is used here, but a value with any field
//! the incumbent refuses is refused whole.
use serde_json::Value;

pub const POLICY_KEY: &str = "pricing.repricing-engine";

/// `listActivePolicyDocuments`' candidates in its order. Only the value and
/// the window are read.
pub const ACTIVE_SQL: &str =
    "SELECT value, effective_from, effective_until FROM platform_policy_documents
     WHERE policy_key = $1
       AND status = 'active'
     ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// `REPRICING_ENGINE_LAUNCH_POLICY_VALUE.productRoundCooldownMinutes`.
pub const LAUNCH_COOLDOWN_MINUTES: f64 = 30.0;

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// The cooldown in minutes.
    Minutes(f64),
    /// The incumbent throws, which quarantines the stream.
    Throw,
    /// A coercion this port does not reproduce; the group stalls.
    Unknown,
}

/// One active candidate: its value and `Date.parse` of each window bound,
/// `None` for a bound this port does not render.
pub struct Candidate {
    pub value: Value,
    pub from_ms: Option<i64>,
    pub until_ms: Option<Option<i64>>,
}

/// `pickEffectiveCandidate` then `decodeValue`, or the launch value when no
/// candidate covers `at_ms`.
pub fn resolve(candidates: &[Candidate], at_ms: i64) -> Outcome {
    for candidate in candidates {
        let (Some(from), Some(until)) = (candidate.from_ms, candidate.until_ms) else {
            return Outcome::Unknown;
        };
        if from <= at_ms && until.is_none_or(|until| at_ms < until) {
            return decode(&candidate.value).map_or_else(|refused| refused, Outcome::Minutes);
        }
    }
    Outcome::Minutes(LAUNCH_COOLDOWN_MINUTES)
}

/// `decodeRepricingEnginePolicyValue`: each field in the order it is read,
/// the first refusal deciding.
fn decode(raw: &Value) -> Result<f64, Outcome> {
    let Value::Object(record) = raw else {
        return Err(Outcome::Throw);
    };
    let bounded = |name: &str, min: f64, max: f64| bounded(record.get(name), min, max);
    // Historical revisions have neither breaker field, and the launch value's
    // is within the bounds. Neither is used here, so the lowest stands in.
    let breaker = |name: &str, min: f64, max: f64| {
        record
            .get(name)
            .map_or(Ok(min), |value| self::bounded(Some(value), min, max))
    };
    whole(breaker("spiralBreakerRounds", 2.0, 10.0)?)?;
    if record.contains_key("shippingBasketHistoryDays") {
        whole(bounded("shippingBasketHistoryDays", 1.0, 365.0)?)?;
    }
    let minutes = bounded("productRoundCooldownMinutes", 15.0, 60.0)?;
    bounded("pauseResumeStableHours", 1.0, 72.0)?;
    bounded("repauseCooldownHours", 0.0, 24.0)?;
    bounded("lastSoldFreshForDays", 1.0, 365.0)?;
    bounded("hardAskOutlierPriceRatio", 2.0, 1000.0)?;
    breaker("spiralBreakerFreezeMinutes", 60.0, 1440.0)?;
    Ok(minutes)
}

fn whole(value: f64) -> Result<(), Outcome> {
    if value.fract() == 0.0 {
        Ok(())
    } else {
        Err(Outcome::Throw)
    }
}

/// `boundedNumber`: `Number(value)` within the bounds. `Number` of a string or
/// an array is not reproduced.
fn bounded(value: Option<&Value>, min: f64, max: f64) -> Result<f64, Outcome> {
    let number = match value {
        None | Some(Value::Object(_)) => return Err(Outcome::Throw),
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().ok_or(Outcome::Unknown)?,
        Some(Value::String(_) | Value::Array(_)) => return Err(Outcome::Unknown),
    };
    if (min..=max).contains(&number) {
        Ok(number)
    } else {
        Err(Outcome::Throw)
    }
}
