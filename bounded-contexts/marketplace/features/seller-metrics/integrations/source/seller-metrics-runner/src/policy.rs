//! `resolvePolicy(marketplaceSellerBehavioralMetricsPolicy, { at: now })`
//! over the active document rows, read fresh in the group's transaction.

use serde_json::Value;

pub const POLICY_KEY: &str = "marketplace.seller-behavioral-metrics";

/// `listActivePolicyDocuments`' candidates in its order. Only the value and
/// the window are read.
pub const ACTIVE_SQL: &str = "SELECT value, effective_from, effective_until
       FROM platform_policy_documents
      WHERE policy_key = $1
        AND status = 'active'
      ORDER BY effective_from DESC, updated_at DESC, document_id DESC";

/// The recompute uses the window and the dispatch hours. The other two decide what a buyer is shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Policy {
    pub window_days: i64,
    pub min_display_order_count: i64,
    pub dispatch_window_hours: i64,
    pub buyer_facing_chips_enabled: bool,
}

/// `MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE`.
pub const LAUNCH: Policy = Policy {
    window_days: 90,
    min_display_order_count: 10,
    dispatch_window_hours: 48,
    buyer_facing_chips_enabled: false,
};

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome<T> {
    Value(T),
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
/// candidate covers `at`. `at_ms` is `Date.parse(at)` when this port can
/// compute it. With no candidates no instant is needed.
pub fn resolve(candidates: &[Candidate], at_ms: Option<i64>) -> Outcome<Policy> {
    if candidates.is_empty() {
        return Outcome::Value(LAUNCH);
    }
    let Some(at) = at_ms else {
        return Outcome::Unknown;
    };
    for candidate in candidates {
        let (Some(from), Some(until)) = (candidate.from_ms, candidate.until_ms) else {
            return Outcome::Unknown;
        };
        if from <= at && until.is_none_or(|until| at < until) {
            return decode(&candidate.value);
        }
    }
    Outcome::Value(LAUNCH)
}

/// `decodeMarketplaceSellerBehavioralMetricsPolicyValue`, field by field in
/// its order, the first refusal deciding.
pub fn decode(raw: &Value) -> Outcome<Policy> {
    let Value::Object(record) = raw else {
        return Outcome::Throw;
    };
    let window_days = match bounded(record.get("windowDays"), 7, 365) {
        Outcome::Value(v) => v,
        Outcome::Throw => return Outcome::Throw,
        Outcome::Unknown => return Outcome::Unknown,
    };
    let min_display_order_count = match bounded(record.get("minDisplayOrderCount"), 1, 1000) {
        Outcome::Value(v) => v,
        Outcome::Throw => return Outcome::Throw,
        Outcome::Unknown => return Outcome::Unknown,
    };
    let dispatch_window_hours = match bounded(record.get("dispatchWindowHours"), 1, 24 * 30) {
        Outcome::Value(v) => v,
        Outcome::Throw => return Outcome::Throw,
        Outcome::Unknown => return Outcome::Unknown,
    };
    let Some(&Value::Bool(buyer_facing_chips_enabled)) = record.get("buyerFacingChipsEnabled")
    else {
        return Outcome::Throw;
    };
    Outcome::Value(Policy {
        window_days,
        min_display_order_count,
        dispatch_window_hours,
        buyer_facing_chips_enabled,
    })
}

/// `normalizeBoundedInteger`: `Number(value)` must be an integer in range.
/// `Number` of a string or an array is not reproduced.
fn bounded(value: Option<&Value>, min: i64, max: i64) -> Outcome<i64> {
    let number = match value {
        None => return Outcome::Throw,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => match n.as_f64() {
            Some(n) => n,
            None => return Outcome::Unknown,
        },
        Some(Value::Object(_)) => return Outcome::Throw,
        Some(Value::String(_) | Value::Array(_)) => return Outcome::Unknown,
    };
    if number.is_finite() && number.fract() == 0.0 && (min as f64..=max as f64).contains(&number) {
        Outcome::Value(number as i64)
    } else {
        Outcome::Throw
    }
}

/// V8's `Date.parse` of an ISO date-time with seconds and an offset or `Z`,
/// keeping the first three fraction digits. Anything else, including a day
/// past the month's end or hour 24 (which V8 normalizes), is `None`.
pub fn instant(text: &str) -> Option<i64> {
    let b = text.as_bytes();
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = b.get(range)?;
        part.iter()
            .all(u8::is_ascii_digit)
            .then(|| part.iter().fold(0i64, |n, d| n * 10 + i64::from(d - b'0')))
    };
    let (year, month, day) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    let (hour, minute, second) = (digits(11..13)?, digits(14..16)?, digits(17..19)?);
    if b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || b.get(10) != Some(&b'T')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
    {
        return None;
    }
    let mut at = 19;
    let mut millis = 0;
    if b.get(at) == Some(&b'.') {
        let count = b[at + 1..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count();
        if !(1..=9).contains(&count) {
            return None;
        }
        for i in 0..3 {
            millis = millis * 10
                + b.get(at + 1 + i)
                    .filter(|_| i < count)
                    .map_or(0, |d| i64::from(d - b'0'));
        }
        at += 1 + count;
    }
    let offset = match b.get(at..)? {
        b"Z" => 0,
        [sign @ (b'+' | b'-'), _, _, b':', _, _] => {
            let (h, m) = (digits(at + 1..at + 3)?, digits(at + 4..at + 6)?);
            if h > 23 || m > 59 {
                return None;
            }
            if *sign == b'+' {
                h * 60 + m
            } else {
                -(h * 60 + m)
            }
        }
        _ => return None,
    };
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some(((days * 24 + hour) * 60 + minute - offset) * 60_000 + second * 1000 + millis)
}

fn days_in_month(year: i64, month: i64) -> i64 {
    match month {
        2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}
