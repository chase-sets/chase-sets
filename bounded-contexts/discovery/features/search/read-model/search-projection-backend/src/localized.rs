use serde_json::{Value, json};

use crate::envelope::{DecodeError::InvalidPayload, Decoded};

#[derive(Debug, PartialEq)]
pub struct Text {
    pub map: Value,
    pub resolved: String,
}

impl Text {
    pub fn plain(value: String) -> Self {
        let values = if value.is_empty() {
            json!({})
        } else {
            json!({"en": value})
        };
        Self {
            map: json!({"defaultLocale": "en", "values": values}),
            resolved: value,
        }
    }

    pub(crate) fn decode(value: &Value) -> Decoded<Self> {
        if let (Some(locale), Some(values)) = (value.get("defaultLocale"), value.get("values")) {
            // Do not canonicalize tags, trim translations, or drop extra keys.
            let resolved = resolve(values, locale)?;
            Ok(Self {
                map: value.clone(),
                resolved,
            })
        } else {
            Ok(Self::plain(js_string(value)?))
        }
    }
}

// ECMAScript String(value ?? ""), including Array.toString's recursive join.
fn js_string(value: &Value) -> Decoded<String> {
    Ok(match value {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => ryu_js::Buffer::new()
            .format(n.as_f64().ok_or(InvalidPayload("number"))?)
            .into(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(js_string)
            .collect::<Decoded<Vec<_>>>()?
            .join(","),
        Value::Object(o) if o.contains_key("toString") => return Err(InvalidPayload("toString")),
        Value::Object(_) => "[object Object]".into(),
    })
}

fn index(key: &str) -> Option<u32> {
    key.parse::<u32>()
        .ok()
        .filter(|n| *n != u32::MAX && n.to_string() == key)
}

// JS property lookup precedes Object.values fallback. Even malformed values
// containers can select a prototype member rather than their first entry.
fn inherited(values: &Value, key: &str) -> bool {
    if matches!(
        key,
        "__defineGetter__"
            | "__defineSetter__"
            | "__lookupGetter__"
            | "__lookupSetter__"
            | "__proto__"
            | "constructor"
            | "hasOwnProperty"
            | "isPrototypeOf"
            | "propertyIsEnumerable"
            | "toLocaleString"
            | "toString"
            | "valueOf"
    ) {
        return true;
    }
    match values {
        Value::String(_) => matches!(
            key,
            "anchor"
                | "at"
                | "big"
                | "blink"
                | "bold"
                | "charAt"
                | "charCodeAt"
                | "codePointAt"
                | "concat"
                | "endsWith"
                | "fixed"
                | "fontcolor"
                | "fontsize"
                | "includes"
                | "indexOf"
                | "isWellFormed"
                | "italics"
                | "lastIndexOf"
                | "link"
                | "localeCompare"
                | "match"
                | "matchAll"
                | "normalize"
                | "padEnd"
                | "padStart"
                | "repeat"
                | "replace"
                | "replaceAll"
                | "search"
                | "slice"
                | "small"
                | "split"
                | "startsWith"
                | "strike"
                | "sub"
                | "substr"
                | "substring"
                | "sup"
                | "toLocaleLowerCase"
                | "toLocaleUpperCase"
                | "toLowerCase"
                | "toUpperCase"
                | "toWellFormed"
                | "trim"
                | "trimEnd"
                | "trimLeft"
                | "trimRight"
                | "trimStart"
        ),
        Value::Array(_) => matches!(
            key,
            "at" | "concat"
                | "copyWithin"
                | "entries"
                | "every"
                | "fill"
                | "filter"
                | "find"
                | "findIndex"
                | "findLast"
                | "findLastIndex"
                | "flat"
                | "flatMap"
                | "forEach"
                | "includes"
                | "indexOf"
                | "join"
                | "keys"
                | "lastIndexOf"
                | "map"
                | "pop"
                | "push"
                | "reduce"
                | "reduceRight"
                | "reverse"
                | "shift"
                | "slice"
                | "some"
                | "sort"
                | "splice"
                | "toReversed"
                | "toSorted"
                | "toSpliced"
                | "unshift"
                | "values"
                | "with"
        ),
        Value::Number(_) => matches!(key, "toExponential" | "toFixed" | "toPrecision"),
        _ => false,
    }
}

fn resolve(values: &Value, locale: &Value) -> Decoded<String> {
    let english = &values["en"];
    let selected = if !english.is_null() {
        english
    } else {
        let key = if locale.is_null() {
            "null".into()
        } else {
            js_string(locale)?
        };
        if !values.is_null() && values.get(&key).is_none() && inherited(values, &key) {
            return Err(InvalidPayload("defaultLocale"));
        }
        // With an unchecked string in place of a map, indexed access and
        // Object.values both expose UTF-16 code units, not code points.
        if let Value::String(s) = values {
            if key == "length" {
                return Err(InvalidPayload("translation"));
            }
            let unit = index(&key)
                .and_then(|i| s.encode_utf16().nth(i as usize))
                .or_else(|| s.encode_utf16().next());
            return match unit {
                None => Ok(String::new()),
                Some(u) => char::from_u32(u.into())
                    .map(|c| c.to_string())
                    .ok_or(InvalidPayload("translation")),
            };
        }
        let (preferred, first) = match values {
            Value::Object(map) => {
                // Object.values enumerates array-index keys before insertion-ordered keys.
                let first = map
                    .iter()
                    .min_by_key(|(k, _)| index(k).unwrap_or(u32::MAX))
                    .map(|(_, v)| v);
                (map.get(&key), first)
            }
            Value::Array(a) if key != "length" => {
                (index(&key).and_then(|n| a.get(n as usize)), a.first())
            }
            Value::Bool(_) | Value::Number(_) => (None, None),
            _ => return Err(InvalidPayload("values")),
        };
        preferred
            .filter(|v| !v.is_null())
            .or(first)
            .unwrap_or(&Value::Null)
    };
    match selected {
        Value::Null => Ok(String::new()),
        Value::String(s) => Ok(s.clone()),
        _ => Err(InvalidPayload("translation")),
    }
}

pub(crate) fn trim_subtitle(text: &str) -> &str {
    // ECMAScript trim includes BOM but not NEL.
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}
