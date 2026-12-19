//! The leased Pricing Economics override replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored override fact becomes the upsert
//! of the incumbent `buildEconomicsOverrideProjectionHandlers`, after the same
//! validation, with the values node-postgres would bind. See the README for
//! what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "pricing.pricing-economics-overrides-projection";
pub const PROJECTION: &str = "pricing-economics-overrides-projection";
pub const CHECKPOINT: &str = "pricing-economics-overrides-projection:pricing:v1";
pub const LEASE: &str = "projection-group:pricing.pricing-economics-overrides-projection";
pub const SET: &str = "pricing.economics-fact-override-set";
pub const CLEARED: &str = "pricing.economics-fact-override-cleared";
/// The worker graph's order (sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [CLEARED, SET];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["pricing."];
/// The group's `ownedTables`. Its reset is replay-only: the upsert is guarded
/// by the stream's version, so a replay converges over the kept rows.
pub const OWNED_TABLES: &[&str] = &["pricing_economics_overrides"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "pricing",
    target: "pricing",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "economics override mutation rejected",
    interrupted: "economics override transaction interrupted",
};

pub const OVERRIDE_SQL: &str = r#"INSERT INTO pricing_economics_overrides (
         account_id,
         scope_key,
         currency_code,
         fact_name,
         override_state,
         override_value,
         set_at,
         cleared_at,
         last_stream_version,
         last_source_event_id,
         last_source_event_recorded_at
       )
       SELECT $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11
       WHERE NOT EXISTS (
         SELECT 1
         FROM pricing_economics_overrides AS stream_watermark
         WHERE stream_watermark.account_id = $1
           AND stream_watermark.scope_key = $2
           AND stream_watermark.currency_code = $3
           AND stream_watermark.last_stream_version >= $9
       )
       ON CONFLICT (account_id, scope_key, currency_code, fact_name) DO UPDATE
       SET override_state = EXCLUDED.override_state,
           override_value = EXCLUDED.override_value,
           set_at = EXCLUDED.set_at,
           cleared_at = EXCLUDED.cleared_at,
           last_stream_version = EXCLUDED.last_stream_version,
           last_source_event_id = EXCLUDED.last_source_event_id,
           last_source_event_recorded_at = EXCLUDED.last_source_event_recorded_at
       WHERE pricing_economics_overrides.last_stream_version < EXCLUDED.last_stream_version"#;

/// `economicsFactNames`.
pub const FACT_NAMES: [&str; 12] = [
    "platformFeeRelativeBps",
    "platformFeeFixedPerUnitAmount",
    "platformFeeCapPerUnitAmount",
    "sellerHandlingRelativeBps",
    "sellerHandlingFixedPerUnitAmount",
    "sellerHandlingCapPerUnitAmount",
    "shippingAllowanceBps",
    "costBasisShareOfMarketBps",
    "costBasisCoverageBps",
    "costBasisDiscountPerUnitAmount",
    "turnaroundDays",
    "dailyReturnHurdle",
];
/// `parsePayload`'s exact member set, sorted.
pub const PAYLOAD_KEYS: [&str; 6] = [
    "accountId",
    "currency",
    "factName",
    "occurredAt",
    "scopeKey",
    "value",
];
/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX_CENTS: u128 = 999_999_999_999;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The handler throws (its stream version, payload shape, identity,
    /// scope key, currency, fact name, value or instant check), which
    /// quarantines the stream.
    Poison(&'static str),
}

/// The incumbent's write for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    // `Number.isSafeInteger(event.streamVersion) && event.streamVersion >= 1`.
    if !(1..=9_007_199_254_740_991).contains(&row.version) {
        return Err(Stop::Poison("streamVersion"));
    }
    let set = row.kind == SET;
    let payload = parse_payload(data, set)?;
    let value = if set {
        Some(fact_value(
            payload.fact_name,
            data.get("value"),
            payload.currency,
        )?)
    } else {
        None
    };
    let at = Some(payload.occurred_at.to_owned());
    Ok(Some(Statement {
        sql: OVERRIDE_SQL,
        values: vec![
            Some(payload.account_id.to_owned()),
            Some(payload.scope_key.to_owned()),
            Some(payload.currency.to_owned()),
            Some(payload.fact_name.to_owned()),
            Some(if set { "active" } else { "cleared" }.to_owned()),
            value,
            if set { at.clone() } else { None },
            if set { None } else { at },
            Some(row.version.to_string()),
            Some(row.id.clone()),
            Some(row.recorded_at.clone()),
        ],
    }))
}

struct Payload<'a> {
    account_id: &'a str,
    scope_key: &'a str,
    currency: &'a str,
    fact_name: &'a str,
    occurred_at: &'a str,
}

/// `parsePayload`: exactly the six members, then each check in its order.
fn parse_payload(data: &Map<String, Value>, set: bool) -> Result<Payload<'_>, Stop> {
    if data.len() != PAYLOAD_KEYS.len() || !PAYLOAD_KEYS.iter().all(|k| data.contains_key(*k)) {
        return Err(Stop::Poison("shape"));
    }
    let account_id = trimmed(data.get("accountId")).ok_or(Stop::Poison("accountId"))?;
    let scope_key = scope_key(data.get("scopeKey")).ok_or(Stop::Poison("scopeKey"))?;
    let currency = currency(data.get("currency")).ok_or(Stop::Poison("currency"))?;
    let fact_name = match data.get("factName") {
        Some(Value::String(name)) if FACT_NAMES.contains(&name.as_str()) => name.as_str(),
        _ => return Err(Stop::Poison("factName")),
    };
    if !set && data.get("value") != Some(&Value::Null) {
        return Err(Stop::Poison("value"));
    }
    let occurred_at = data
        .get("occurredAt")
        .and_then(trimmed_str)
        .filter(|s| rfc3339_instant(s))
        .ok_or(Stop::Poison("occurredAt"))?;
    Ok(Payload {
        account_id,
        scope_key,
        currency,
        fact_name,
        occurred_at,
    })
}

/// `requireNonEmptyString` (and the projection's `identity`): a non-empty
/// string that JavaScript's `trim` leaves unchanged.
fn trimmed_str(value: &Value) -> Option<&str> {
    match value {
        Value::String(s) if !s.is_empty() && js::trim(s) == s => Some(s),
        _ => None,
    }
}

fn trimmed(value: Option<&Value>) -> Option<&str> {
    value.and_then(trimmed_str)
}

/// `requireEconomicsScopeKey`.
fn scope_key(value: Option<&Value>) -> Option<&str> {
    let Some(Value::String(key)) = value else {
        return None;
    };
    if key == "native-marketplace" {
        return Some(key);
    }
    let connection = key.strip_prefix("channel-connection:")?;
    (!connection.is_empty() && js::trim(connection) == connection).then_some(key)
}

/// `requireCurrency`: three ASCII lowercase letters.
fn currency(value: Option<&Value>) -> Option<&str> {
    match value {
        Some(Value::String(c)) if c.len() == 3 && c.bytes().all(|b| b.is_ascii_lowercase()) => {
            Some(c)
        }
        _ => None,
    }
}

/// `parseFactValue` for a set override, as the `JSON.stringify` text the
/// incumbent binds into the jsonb placeholder.
fn fact_value(name: &str, raw: Option<&Value>, currency: &str) -> Result<String, Stop> {
    let fail = Stop::Poison("value");
    let raw = raw.ok_or(Stop::Poison("value"))?;
    let money = |signed: bool| -> Result<String, Stop> {
        let Value::Object(record) = raw else {
            return Err(Stop::Poison("value"));
        };
        if record.len() != 2 || !record.contains_key("amount") || !record.contains_key("currency") {
            return Err(Stop::Poison("value"));
        }
        let amount = trimmed(record.get("amount")).ok_or(Stop::Poison("value"))?;
        if !canonical_money(amount, signed) {
            return Err(Stop::Poison("value"));
        }
        let own = self::currency(record.get("currency")).ok_or(Stop::Poison("value"))?;
        if own != currency {
            return Err(Stop::Poison("value"));
        }
        Ok(js::stringify(&json!({"amount": amount, "currency": own})))
    };
    match name {
        "platformFeeRelativeBps"
        | "sellerHandlingRelativeBps"
        | "shippingAllowanceBps"
        | "costBasisShareOfMarketBps"
        | "costBasisCoverageBps" => {
            let n = number(raw).ok_or(fail)?;
            if n.fract() != 0.0 || !(0.0..=10_000.0).contains(&n) {
                return Err(Stop::Poison("value"));
            }
            Ok(js::stringify(raw))
        }
        "platformFeeFixedPerUnitAmount" | "sellerHandlingFixedPerUnitAmount" => money(false),
        "platformFeeCapPerUnitAmount" | "sellerHandlingCapPerUnitAmount" => {
            if raw.is_null() {
                Ok("null".to_owned())
            } else {
                money(false)
            }
        }
        "costBasisDiscountPerUnitAmount" => money(true),
        "turnaroundDays" => {
            let n = number(raw).ok_or(fail)?;
            if n < 0.0 {
                return Err(Stop::Poison("value"));
            }
            Ok(js::stringify(raw))
        }
        _ => {
            number(raw).ok_or(fail)?;
            Ok(js::stringify(raw))
        }
    }
}

/// A finite JavaScript number (`typeof value === "number"` and
/// `Number.isFinite`).
fn number(value: &Value) -> Option<f64> {
    value.as_f64().filter(|f| f.is_finite())
}

/// `isCanonicalMoneyAmount`, or for a signed amount
/// `normalizeSignedMoneyAmount(amount) === amount`: digits with no leading
/// zero (or a single zero), exactly two decimals, at most
/// `MONEY_AMOUNT_MAX_CENTS`, and for a signed amount a minus only before a
/// non-zero amount.
pub fn canonical_money(amount: &str, signed: bool) -> bool {
    let (negative, unsigned) = match amount.strip_prefix('-') {
        Some(rest) if signed => (true, rest),
        _ => (false, amount),
    };
    let Some((whole, cents)) = unsigned.split_once('.') else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || cents.len() != 2 || !digits(cents) {
        return false;
    }
    if whole.len() > 1 && whole.starts_with('0') || whole.len() > 10 {
        return false;
    }
    let total =
        whole.parse::<u128>().unwrap_or(u128::MAX) * 100 + cents.parse::<u128>().unwrap_or(0);
    total <= MAX_CENTS && !(negative && total == 0)
}

/// `requireRfc3339Instant` after its string check: the pattern, then V8's
/// `Date.parse` of an ISO date-time. V8 takes any month 01-12 and day 01-31
/// without checking the month's length, hours 00-24 (24 only at exactly
/// midnight), minutes and seconds 00-59, and an offset of at most 23:59.
pub fn rfc3339_instant(text: &str) -> bool {
    let b = text.as_bytes();
    let d = |i: usize, n: usize| {
        b.get(i..i + n)
            .is_some_and(|s| s.iter().all(u8::is_ascii_digit))
    };
    let at = |i: usize, c: u8| b.get(i) == Some(&c);
    if !(d(0, 4) && at(4, b'-') && d(5, 2) && at(7, b'-') && d(8, 2) && at(10, b'T'))
        || !(d(11, 2) && at(13, b':') && d(14, 2) && at(16, b':') && d(17, 2))
    {
        return false;
    }
    let mut i = 19;
    let mut fraction_zero = true;
    if at(i, b'.') {
        let digits = b[i + 1..].iter().take_while(|c| c.is_ascii_digit()).count();
        if !(1..=9).contains(&digits) {
            return false;
        }
        fraction_zero = b[i + 1..i + 1 + digits].iter().all(|&c| c == b'0');
        i += 1 + digits;
    }
    let offset_ok = match b.get(i) {
        Some(b'Z') => i + 1 == b.len(),
        Some(b'+' | b'-') => {
            i + 6 == b.len()
                && d(i + 1, 2)
                && at(i + 3, b':')
                && d(i + 4, 2)
                && num(&b[i + 1..i + 3]) <= 23
                && num(&b[i + 4..i + 6]) <= 59
        }
        _ => false,
    };
    let (month, day) = (num(&b[5..7]), num(&b[8..10]));
    let (hour, minute, second) = (num(&b[11..13]), num(&b[14..16]), num(&b[17..19]));
    offset_ok
        && (1..=12).contains(&month)
        && (1..=31).contains(&day)
        && minute <= 59
        && second <= 59
        && (hour < 24 || hour == 24 && minute == 0 && second == 0 && fraction_zero)
}

fn num(digits: &[u8]) -> u32 {
    digits.iter().fold(0, |n, d| n * 10 + u32::from(d - b'0'))
}
