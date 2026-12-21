//! `@chase-sets/localization/core`'s localized text maps as the mirror reads
//! them: `coerceLocalizedTextMap`, `coerceDimensionOptionLabel`,
//! `normalizeLocaleCode` and `resolveLocalizedTextMap`. Mirrored from the
//! Inventory catalog item runner and the native Catalog mirror, whose crates
//! build separately.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

/// A normalized map's `values`: locale to trimmed, non-blank text. Its order
/// is immaterial: every map is written to `jsonb` or resolved by key.
pub type Values = BTreeMap<String, String>;

/// `coerceLocalizedTextMap`. A string is its English text; an object's
/// `values` object (or array, whose indices are its keys) is normalized;
/// anything else, arrays included, is empty.
pub fn coerce(value: Option<&Value>) -> Result<Values, Stop> {
    match value {
        Some(Value::String(s)) => Ok(from_string(s)),
        Some(Value::Object(map)) => match map.get("values") {
            Some(Value::Object(values)) => normalize(
                jsonb_order(values)
                    .into_iter()
                    .map(|(k, v)| (k.to_owned(), v)),
            ),
            Some(Value::Array(items)) => {
                normalize(items.iter().enumerate().map(|(i, v)| (i.to_string(), v)))
            }
            _ => Ok(Values::new()),
        },
        _ => Ok(Values::new()),
    }
}

/// `coerceDimensionOptionLabel`: an array of `{ locale, value }` entries
/// (each other entry skipped) becomes a map, a later entry for the same
/// locale replacing an earlier one in the earlier one's place; anything else
/// is `coerce`'s.
pub fn coerce_option_label(value: Option<&Value>) -> Result<Values, Stop> {
    let Some(Value::Array(items)) = value else {
        return coerce(value);
    };
    let mut entries: Vec<(String, &Value)> = Vec::new();
    for item in items {
        let (Some(Value::String(locale)), Some(text @ Value::String(_))) =
            (item.get("locale"), item.get("value"))
        else {
            continue;
        };
        match entries.iter_mut().find(|(k, _)| k == locale) {
            Some(entry) => entry.1 = text,
            None => entries.push((locale.clone(), text)),
        }
    }
    normalize(entries.into_iter())
}

/// `localizedTextMapFromString`.
pub fn from_string(s: &str) -> Values {
    let trimmed = js::trim(s);
    let mut values = Values::new();
    if !trimmed.is_empty() {
        values.insert("en".to_owned(), trimmed.to_owned());
    }
    values
}

/// `resolveLocalizedTextMap` for English: the English text, else empty.
pub fn resolve(values: &Values) -> String {
    values.get("en").cloned().unwrap_or_default()
}

/// The map as `JSON.stringify` writes it, up to member order.
pub fn to_json(values: &Values) -> Value {
    json!({ "defaultLocale": "en", "values": values })
}

/// The members of a parsed `jsonb` object in the order JavaScript sees them:
/// `jsonb` stores keys shorter first, then by bytes, and node-postgres's
/// `JSON.parse` keeps that order. (Integer-like keys, which JavaScript lists
/// first, never normalize to a locale, so their place is immaterial.)
pub fn jsonb_order(map: &Map<String, Value>) -> Vec<(&str, &Value)> {
    let mut members: Vec<(&str, &Value)> = map.iter().map(|(k, v)| (k.as_str(), v)).collect();
    members.sort_by(|a, b| (a.0.len(), a.0.as_bytes()).cmp(&(b.0.len(), b.0.as_bytes())));
    members
}

/// The filter and `normalizeLocalizedTextMap` over entries in JavaScript's
/// order: string text that is not blank is kept, trimmed, under its
/// normalized locale, a later entry for a locale replacing an earlier one.
/// Any locale `normalizeLocaleCode` throws on refuses the map as the
/// incumbent does; otherwise a locale outside ASCII stalls.
fn normalize<'a>(entries: impl Iterator<Item = (String, &'a Value)>) -> Result<Values, Stop> {
    let mut values = Values::new();
    let mut foreign = false;
    let mut throws = false;
    for (locale, text) in entries {
        let Value::String(text) = text else { continue };
        let text = js::trim(text);
        if text.is_empty() {
            continue;
        }
        let locale = js::trim(&locale);
        if !locale.is_ascii() {
            foreign = true;
            continue;
        }
        match normalize_locale(locale) {
            Some(code) => {
                values.insert(code, text.to_owned());
            }
            None => throws = true,
        }
    }
    if throws {
        Err(Stop::Poison)
    } else if foreign {
        Err(Stop::ForeignLocale)
    } else {
        Ok(values)
    }
}

/// `normalizeLocaleCode` for a trimmed ASCII locale; None where it throws.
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
