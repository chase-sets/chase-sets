//! The JavaScript operations the incumbent applies to a parsed payload or
//! page, over `serde_json` values. `None` is `undefined`.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use std::cmp::Ordering;

pub type Js<'a> = Option<&'a Value>;

pub const NULL: &Value = &Value::Null;

/// `value == null`.
pub fn nullish(value: Js<'_>) -> bool {
    matches!(value, None | Some(Value::Null))
}

/// `value.key`, which throws on undefined and null. No name the incumbent
/// reads is a member of a string, number, boolean or array.
pub fn member<'a>(value: Js<'a>, key: &str) -> Result<Js<'a>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::Object(fields)) => Ok(fields.get(key)),
        Some(_) => Ok(None),
    }
}

/// `Boolean(value)`.
pub fn truthy(value: Js<'_>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `left === right`. The incumbent never compares an object or array with
/// itself, and two of them are never equal.
pub fn same(left: Js<'_>, right: Js<'_>) -> bool {
    match (left, right) {
        (None, None) | (Some(Value::Null), Some(Value::Null)) => true,
        (Some(Value::Bool(a)), Some(Value::Bool(b))) => a == b,
        (Some(Value::Number(a)), Some(Value::Number(b))) => a.as_f64() == b.as_f64(),
        (Some(Value::String(a)), Some(Value::String(b))) => a == b,
        _ => false,
    }
}

/// `value === text`.
pub fn is(value: Js<'_>, text: &str) -> bool {
    value.and_then(Value::as_str) == Some(text)
}

/// `${value}`. An array or object is refused.
pub fn text(value: Js<'_>) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion),
        Some(scalar) => js::stringify(scalar),
    })
}

/// The receiver of `some`, `map`, `filter`, `flatMap` or `find`: anything but
/// an array has no such method, so the call throws.
pub fn list(value: Js<'_>) -> Result<&[Value], Stop> {
    match value {
        Some(Value::Array(items)) => Ok(items),
        _ => Err(Stop::Poison),
    }
}

/// `[...value]` or `value.at(-1)` where nothing above it called an array
/// method: a string has characters, which this port does not build.
pub fn spread(value: Js<'_>) -> Result<&[Value], Stop> {
    match value {
        Some(Value::String(_)) => Err(Stop::Coercion),
        value => list(value),
    }
}

/// `{ ...value }` of an object. Any other value is refused.
pub fn fields(value: Js<'_>) -> Result<Map<String, Value>, Stop> {
    match value {
        Some(Value::Object(fields)) => Ok(fields.clone()),
        _ => Err(Stop::Coercion),
    }
}

/// Sets an object's member; an undefined one reads and renders as absent.
pub fn set(object: &mut Map<String, Value>, key: &str, value: Js<'_>) {
    match value {
        Some(value) => object.insert(key.to_owned(), value.clone()),
        None => object.remove(key),
    };
}

/// An object literal's members, leaving out the undefined ones.
pub fn object(members: &[(&str, Js<'_>)]) -> Value {
    let mut object = Map::new();
    for (key, value) in members {
        set(&mut object, key, *value);
    }
    Value::Object(object)
}

/// `left.localeCompare(right)`. Without a string on the left it throws; a
/// string against anything else is refused, since the sort decides which side
/// is the left one.
pub fn locale_compare(left: Js<'_>, right: Js<'_>) -> Result<Ordering, Stop> {
    match (left, right) {
        (Some(Value::String(a)), Some(Value::String(b))) => collate(a, b).ok_or(Stop::Collation),
        (Some(Value::String(_)), _) | (_, Some(Value::String(_))) => Err(Stop::Order),
        _ => Err(Stop::Poison),
    }
}

/// The primary order of printable ASCII but its letters in ICU's root
/// collation, which Node's default `en-US` uses unchanged.
const PRIMARY: &[u8] = b" _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789";

fn primary(byte: u8) -> Option<usize> {
    if byte.is_ascii_alphabetic() {
        return Some(PRIMARY.len() + usize::from(byte.to_ascii_lowercase() - b'a'));
    }
    PRIMARY.iter().position(|p| *p == byte)
}

/// `localeCompare` of two strings: by primary order over their whole length,
/// then lower case before upper at the first letter that differs only in case.
/// Beyond printable ASCII only identical strings compare.
pub fn collate(left: &str, right: &str) -> Option<Ordering> {
    if left == right {
        return Some(Ordering::Equal);
    }
    let keys = |text: &str| text.bytes().map(primary).collect::<Option<Vec<_>>>();
    let case = |text: &str| -> Vec<bool> { text.bytes().map(|b| b.is_ascii_uppercase()).collect() };
    Some(
        keys(left)?
            .cmp(&keys(right)?)
            .then_with(|| case(left).cmp(&case(right))),
    )
}
