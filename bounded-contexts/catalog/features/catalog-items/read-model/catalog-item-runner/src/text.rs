//! The Catalog item handlers' localized texts. Their local
//! `coerceLocalizedTextMap` makes a string the English map
//! (`localizedTextMapFromEnglish`) and passes any other value through as
//! stored, unnormalized. `resolveLocalizedTextMap` then reads its English
//! text, and `normalizeLocaleCode` its language code.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

/// The properties every object inherits from `Object.prototype`. Reading one
/// a stored map does not hold itself yields a function or object.
pub const INHERITED: [&str; 12] = [
    "__defineGetter__",
    "__defineSetter__",
    "__lookupGetter__",
    "__lookupSetter__",
    "__proto__",
    "constructor",
    "hasOwnProperty",
    "isPrototypeOf",
    "propertyIsEnumerable",
    "toLocaleString",
    "toString",
    "valueOf",
];

/// A coerced text.
#[derive(Debug, PartialEq)]
pub enum Text<'a> {
    /// `localizedTextMapFromEnglish(value)`: the trimmed text under `en`, or
    /// no values when it is blank.
    English(Option<String>),
    /// Any other value, as stored; `None` is undefined.
    Raw(Option<&'a Value>),
}

impl<'a> Text<'a> {
    /// The handlers' `coerceLocalizedTextMap`.
    pub fn coerce(value: Option<&'a Value>) -> Self {
        match value {
            Some(Value::String(s)) => {
                let trimmed = js::trim(s);
                Text::English((!trimmed.is_empty()).then(|| trimmed.to_owned()))
            }
            other => Text::Raw(other),
        }
    }

    /// `JSON.stringify` of the text, bound to a jsonb column (so member order
    /// is immaterial); undefined binds NULL.
    pub fn json(&self) -> Option<String> {
        match self {
            Text::English(english) => {
                let values = match english {
                    Some(text) => json!({ "en": text }),
                    None => json!({}),
                };
                Some(js::stringify(
                    &json!({ "defaultLocale": "en", "values": values }),
                ))
            }
            Text::Raw(value) => value.map(js::stringify),
        }
    }

    /// `resolveLocalizedTextMap(value)` as node-postgres binds it to a text
    /// column: `""` for a falsy value, else `values.en ?? values[defaultLocale]
    /// ?? values.en ?? ""`. Reading from an undefined or null `values` throws.
    /// This port stalls on `values` that is not an object, a `defaultLocale`
    /// that is an object or array, an inherited key, and an object or array
    /// result.
    pub fn resolve(&self, name: &'static str) -> Result<String, Stop> {
        let value = match self {
            Text::English(english) => return Ok(english.clone().unwrap_or_default()),
            Text::Raw(value) => *value,
        };
        match value {
            None => Ok(String::new()),
            Some(v) if !truthy(v) => Ok(String::new()),
            // `values` is undefined on a number, `true` or a string.
            Some(Value::Number(_) | Value::Bool(_) | Value::String(_)) => Err(Stop::Poison),
            // An array's `values` is `Array.prototype.values`, which has
            // neither `en` nor `undefined`.
            Some(Value::Array(_)) => Ok(String::new()),
            Some(Value::Null) => Ok(String::new()),
            Some(Value::Object(map)) => resolve_map(map, name),
        }
    }
}

fn resolve_map(map: &Map<String, Value>, name: &'static str) -> Result<String, Stop> {
    let values = match map.get("values") {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(Value::Object(values)) => values,
        Some(_) => return Err(Stop::Unresolved(name)),
    };
    let present = |key: &str| values.get(key).filter(|v| !v.is_null());
    if let Some(english) = present("en") {
        return result(english, name);
    }
    let key = match map.get("defaultLocale") {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(number @ Value::Number(_)) => js::stringify(number),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Unresolved(name)),
    };
    if let Some(found) = present(&key) {
        return result(found, name);
    }
    if !values.contains_key(&key) && INHERITED.contains(&key.as_str()) {
        return Err(Stop::Unresolved(name));
    }
    Ok(String::new())
}

/// A resolved value as node-postgres binds it to the text column.
fn result(value: &Value, name: &'static str) -> Result<String, Stop> {
    match value {
        Value::String(s) => Ok(s.clone()),
        Value::Bool(b) => Ok(b.to_string()),
        number @ Value::Number(_) => Ok(js::stringify(number)),
        Value::Array(_) => Err(Stop::ArrayBind(name)),
        Value::Object(_) => Err(Stop::ObjectBind(name)),
        Value::Null => Ok(String::new()),
    }
}

/// JavaScript truthiness of a parsed value.
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// `normalizeLocaleCode(languageCode ?? "en")`. A value that is not a string
/// has no `trim` and throws.
pub fn language(value: Option<&Value>) -> Result<String, Stop> {
    match value {
        None | Some(Value::Null) => Ok("en".to_owned()),
        Some(Value::String(s)) => {
            let trimmed = js::trim(s);
            if !trimmed.is_ascii() {
                return Err(Stop::ForeignLocale);
            }
            normalize_locale(trimmed).ok_or(Stop::Poison)
        }
        Some(_) => Err(Stop::Poison),
    }
}

/// `normalizeLocaleCode` for a trimmed ASCII locale; None where it throws.
/// Mirrored from the Catalog blueprint runner, whose crate builds separately.
pub fn normalize_locale(trimmed: &str) -> Option<String> {
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("jp") {
        return None;
    }
    let mut parts = trimmed.split('-');
    let language = parts.next().unwrap_or_default().to_ascii_lowercase();
    let mut normalized = vec![language];
    for (index, part) in parts.enumerate() {
        normalized.push(if index == 0 && part.len() == 4 {
            let (first, rest) = part.split_at(1);
            first.to_ascii_uppercase() + &rest.to_ascii_lowercase()
        } else if part.len() == 2 {
            part.to_ascii_uppercase()
        } else {
            part.to_ascii_lowercase()
        });
    }
    // `/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/`
    let valid = (2..=3).contains(&normalized[0].len())
        && normalized[0].bytes().all(|b| b.is_ascii_lowercase())
        && normalized[1..]
            .iter()
            .all(|p| (2..=8).contains(&p.len()) && p.bytes().all(|b| b.is_ascii_alphanumeric()));
    valid.then(|| normalized.join("-"))
}
