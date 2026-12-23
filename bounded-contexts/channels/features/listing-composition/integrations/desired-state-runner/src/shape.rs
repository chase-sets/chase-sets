//! The checks `codecs.ts` makes of a stored event's payload, each a throw when
//! it fails, and the JSON the incumbent hashes and stores.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub type Fields = Map<String, Value>;
/// `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE: i64 = 9_007_199_254_740_991;
/// What a text of a stored link or run may hold.
pub const TEXT: usize = 1_000;

pub fn check(holds: bool) -> Result<(), Stop> {
    if holds { Ok(()) } else { Err(Stop::Poison) }
}

pub fn record(value: Option<&Value>) -> Result<&Fields, Stop> {
    value.and_then(Value::as_object).ok_or(Stop::Poison)
}

/// Exactly these members.
pub fn closed(data: &Fields, keys: &[&str]) -> Result<(), Stop> {
    let known = data.keys().all(|key| keys.contains(&key.as_str()));
    check(known && keys.iter().all(|key| data.contains_key(*key)))
}

pub fn string<'v>(data: &'v Fields, key: &str) -> Result<&'v str, Stop> {
    data.get(key).and_then(Value::as_str).ok_or(Stop::Poison)
}

/// A text of 1 to `max` scalars.
pub fn text<'v>(data: &'v Fields, key: &str, max: usize) -> Result<&'v str, Stop> {
    bounded(string(data, key)?, max)
}

pub fn bounded(value: &str, max: usize) -> Result<&str, Stop> {
    check(!value.is_empty() && value.chars().count() <= max)?;
    Ok(value)
}

/// A text or null.
pub fn nullable<'v>(data: &'v Fields, key: &str) -> Result<Option<&'v str>, Stop> {
    match data.get(key) {
        Some(Value::Null) => Ok(None),
        _ => text(data, key, TEXT).map(Some),
    }
}

/// A text or no member. Null is neither.
pub fn optional<'v>(data: &'v Fields, key: &str) -> Result<Option<&'v str>, Stop> {
    match data.get(key) {
        None => Ok(None),
        _ => text(data, key, TEXT).map(Some),
    }
}

/// A safe integer of at least 0.
pub fn count(data: &Fields, key: &str) -> Result<i64, Stop> {
    data.get(key).and_then(whole).ok_or(Stop::Poison)
}

pub fn whole(value: &Value) -> Option<i64> {
    let number = value.as_f64()?;
    (number.fract() == 0.0 && (0.0..=MAX_SAFE as f64).contains(&number)).then_some(number as i64)
}

/// A stored bigint, when `Number` reads it as a safe integer of at least 0.
pub fn safe(value: i64) -> Result<i64, Stop> {
    check((0..=MAX_SAFE).contains(&value))?;
    Ok(value)
}

/// A lowercase SHA-256 digest.
pub fn digest<'v>(data: &'v Fields, key: &str) -> Result<&'v str, Stop> {
    let value = string(data, key)?;
    check(is_digest(value))?;
    Ok(value)
}

pub fn is_digest(value: &str) -> bool {
    let hex = |b: u8| b.is_ascii_digit() || (b'a'..=b'f').contains(&b);
    value.len() == 64 && value.bytes().all(hex)
}

pub fn member<'k>(data: &Fields, key: &str, members: &[&'k str]) -> Result<&'k str, Stop> {
    let value = string(data, key)?;
    let found = members.iter().find(|member| **member == value);
    found.copied().ok_or(Stop::Poison)
}

/// `canonicalJson`: keys in scalar order, numbers and texts as JavaScript
/// writes them.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(canonical).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(fields) => {
            let mut members: Vec<(&String, &Value)> = fields.iter().collect();
            members.sort_by_key(|(key, _)| *key);
            let members: Vec<String> = members
                .into_iter()
                .map(|(key, value)| {
                    let key = js::stringify(&Value::String(key.clone()));
                    format!("{key}:{}", canonical(value))
                })
                .collect();
            format!("{{{}}}", members.join(","))
        }
        scalar => js::stringify(scalar),
    }
}

/// The value as `JSON.stringify` writes it, for a statement that binds jsonb.
pub fn normal(value: &Value) -> Value {
    serde_json::from_str(&js::stringify(value)).unwrap_or(Value::Null)
}

pub fn sha256(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}
