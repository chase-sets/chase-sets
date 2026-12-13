//! The public read of Platform Operations' rate-limit policy, not a rate limiter.

use chase_sets_native_fresh_policy_window::{
    ACTIVE_ORDERED_SQL, ActivePolicyRow, FreshWindow, OrderedActiveDocuments, WindowError,
    resolve_fresh_window,
};
use serde_json::{Map, Value, json};
use std::{fmt, future::Future};

pub const POLICY_KEY: &str = "platform-operations.rate-limits";

#[derive(Debug, PartialEq, Eq)]
pub enum DecodeError {
    PolicyObject,
    Multiplier,
    SurfaceMap,
    EmptyKey,
    OverrideObject(String),
    Max(String),
    Window(String),
    Disabled(String),
    Coercion,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::PolicyObject => f.write_str("Rate-limit policy value must be an object."),
            Self::Multiplier => {
                f.write_str("Rate-limit incident multiplier must be between 0.1 and 10.")
            }
            Self::SurfaceMap => {
                f.write_str("Rate-limit policy 'surfaces' must be an object keyed by surface name.")
            }
            Self::EmptyKey => f.write_str("Rate-limit policy surface keys must be non-empty."),
            Self::OverrideObject(key) => write!(
                f,
                "Rate-limit policy override for surface '{key}' must be an object."
            ),
            Self::Max(key) => write!(
                f,
                "Rate-limit policy 'max' for surface '{key}' must be a whole number between 1 and 1000000."
            ),
            Self::Window(key) => write!(
                f,
                "Rate-limit policy 'windowMs' for surface '{key}' must be a whole number of milliseconds between 1000 and 86400000."
            ),
            Self::Disabled(key) => write!(
                f,
                "Rate-limit policy 'disabled' for surface '{key}' must be a boolean."
            ),
            Self::Coercion => f.write_str("Rate-limit number could not be coerced."),
        }
    }
}

pub fn launch() -> Value {
    json!({"incidentMultiplier":1, "surfaces":{}})
}

pub fn decode(raw: Value) -> Result<Value, DecodeError> {
    let raw = raw.as_object().ok_or(DecodeError::PolicyObject)?;
    let multiplier = match present(raw, "incidentMultiplier") {
        None => 1.0,
        Some(raw) => number(raw)?
            .filter(|n| (0.1..=10.0).contains(n))
            .ok_or(DecodeError::Multiplier)?,
    };
    let mut surfaces = Map::new();
    if let Some(raw) = present(raw, "surfaces") {
        let raw = raw.as_object().ok_or(DecodeError::SurfaceMap)?;
        // Object.entries visits canonical array indices first, then preserves
        // insertion order. That order determines which trimmed key wins.
        let mut entries: Vec<_> = raw.iter().collect();
        entries.sort_by_key(|(key, _)| array_index(key).unwrap_or(u32::MAX));
        for (key, raw) in entries {
            let key = trim_js(key);
            if key.is_empty() {
                return Err(DecodeError::EmptyKey);
            }
            let raw = raw
                .as_object()
                .ok_or_else(|| DecodeError::OverrideObject(key.into()))?;
            let mut decoded = Map::new();
            for (field, lower, upper) in [("max", 1, 1_000_000), ("windowMs", 1_000, 86_400_000)] {
                if let Some(raw) = present(raw, field) {
                    let parsed = number(raw)?
                        .filter(|n| {
                            (f64::from(lower)..=f64::from(upper)).contains(n) && n.fract() == 0.0
                        })
                        .ok_or_else(|| {
                            if field == "max" {
                                DecodeError::Max(key.into())
                            } else {
                                DecodeError::Window(key.into())
                            }
                        })?;
                    decoded.insert(field.into(), json!(parsed as u32));
                }
            }
            if let Some(raw) = present(raw, "disabled") {
                let disabled = raw
                    .as_bool()
                    .ok_or_else(|| DecodeError::Disabled(key.into()))?;
                decoded.insert("disabled".into(), json!(disabled));
            }
            // Assigning this one name on the incumbent's plain object does
            // not emit an own property. Do not serialize it as a surface.
            if key != "__proto__" {
                surfaces.insert(key.into(), Value::Object(decoded));
            }
        }
    }
    let multiplier = if multiplier.fract() == 0.0 {
        json!(multiplier as u8)
    } else {
        json!(multiplier)
    };
    Ok(json!({"incidentMultiplier":multiplier, "surfaces":surfaces}))
}

fn present<'a>(record: &'a Map<String, Value>, field: &str) -> Option<&'a Value> {
    record.get(field).filter(|value| !value.is_null())
}

fn array_index(key: &str) -> Option<u32> {
    let index = key.parse::<u32>().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(index)
}

fn trim_js(s: &str) -> &str {
    s.trim_matches(|ch| {
        matches!(ch,
        '\t'..='\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
    })
}

fn number(raw: &Value) -> Result<Option<f64>, DecodeError> {
    fn array_text_number(raw: &Value) -> Result<Option<f64>, DecodeError> {
        match raw {
            Value::Array(items) => match items.as_slice() {
                [] => Ok(Some(0.0)),
                [item] => array_text_number(item),
                items => {
                    // Join still coerces every element before Number can
                    // reject the comma-separated result.
                    for item in items {
                        array_text_number(item)?;
                    }
                    Ok(None)
                }
            },
            Value::Bool(_) => Ok(None),
            other => number(other),
        }
    }
    Ok(match raw {
        Value::Null => Some(0.0),
        Value::Bool(value) => Some(f64::from(u8::from(*value))),
        Value::Number(value) => value.as_f64(),
        Value::Array(_) => array_text_number(raw)?,
        Value::Object(value) if value.contains_key("toString") => {
            return Err(DecodeError::Coercion);
        }
        Value::Object(_) => None,
        Value::String(s) => {
            let s = trim_js(s);
            if s.is_empty() {
                Some(0.0)
            } else if let Some((radix, digits)) = ["0x", "0X", "0b", "0B", "0o", "0O"]
                .into_iter()
                .zip([16, 16, 2, 2, 8, 8])
                .find_map(|(prefix, radix)| s.strip_prefix(prefix).map(|digits| (radix, digits)))
            {
                if digits.is_empty() || !digits.chars().all(|ch| ch.is_digit(radix)) {
                    None
                } else {
                    let digits = digits.trim_start_matches('0');
                    if digits.is_empty() {
                        Some(0.0)
                    } else {
                        u32::from_str_radix(digits, radix).ok().map(f64::from)
                    }
                }
            } else {
                s.parse().ok()
            }
        }
    })
}

pub struct RateLimitPolicyRead(());

impl RateLimitPolicyRead {
    pub fn statement(&self) -> &'static str {
        ACTIVE_ORDERED_SQL
    }
    pub fn policy_key(&self) -> &'static str {
        POLICY_KEY
    }
}

pub trait RateLimitPolicyDocuments: Sync {
    type Error: Send;
    /// Read in database order with the exact statement and sole fixed key.
    fn select(
        &self,
        read: RateLimitPolicyRead,
    ) -> impl Future<Output = Result<Vec<ActivePolicyRow<Value>>, Self::Error>> + Send;
}

struct Bound<'a, D>(&'a D);

impl<D: RateLimitPolicyDocuments> OrderedActiveDocuments for Bound<'_, D> {
    type Raw = Value;
    type Error = D::Error;
    async fn read_active(&self) -> Result<Vec<ActivePolicyRow<Value>>, Self::Error> {
        self.0.select(RateLimitPolicyRead(())).await
    }
}

pub async fn read<D: RateLimitPolicyDocuments>(
    documents: &D,
    at: &str,
) -> Result<FreshWindow<Value>, WindowError<D::Error, DecodeError>> {
    resolve_fresh_window(&Bound(documents), at, launch, decode).await
}
