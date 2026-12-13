use serde_json::Value;

use crate::DecodeError;

// The projection resolves only the default English text. Keep this coercion
// in parity with contracts/localization/core.ts, including validation of
// non-empty translations for locales that the projection does not select.
pub fn resolve_english(value: &Value) -> Result<String, DecodeError> {
    if let Some(legacy) = value.as_str() {
        return Ok(trim(legacy).into());
    }
    let mut english = "";
    if let Some(values) = value["values"].as_object() {
        for (locale, text) in values {
            let Some(text) = text.as_str().map(trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            if normalize_locale(locale)? == "en" {
                // JS's stable sort of equal normalized tags keeps input order;
                // Object.fromEntries then lets the last value win.
                english = text;
            }
        }
    } else if value["values"].as_array().is_some_and(|values| {
        values
            .iter()
            .any(|v| v.as_str().is_some_and(|v| !trim(v).is_empty()))
    }) {
        // A populated array contributes numeric keys to Object.entries.
        return Err(DecodeError::InvalidLocale);
    }
    Ok(english.into())
}

fn trim(value: &str) -> &str {
    // ECMAScript String.trim, not Rust's Unicode White_Space: BOM is trimmed
    // and NEL is retained.
    value.trim_matches(|c| {
        matches!(c,
            '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
            '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

fn normalize_locale(locale: &str) -> Result<String, DecodeError> {
    let locale = trim(locale);
    if locale.eq_ignore_ascii_case("jp") {
        return Err(DecodeError::InvalidLocale);
    }
    let mut subtags = locale.split('-');
    let language = subtags.next().unwrap_or_default().to_lowercase();
    if !(2..=3).contains(&language.len()) || !language.bytes().all(|b| b.is_ascii_lowercase()) {
        return Err(DecodeError::InvalidLocale);
    }
    let mut normalized = language;
    for (index, part) in subtags.enumerate() {
        let size = part.encode_utf16().count();
        let part = match (index, size) {
            (0, 4) => {
                let mut chars = part.chars();
                let first = chars.next().expect("nonempty locale subtag");
                format!("{}{}", first.to_uppercase(), chars.as_str().to_lowercase())
            }
            (_, 2) => part.to_uppercase(),
            _ => part.to_lowercase(),
        };
        if !(2..=8).contains(&part.len()) || !part.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(DecodeError::InvalidLocale);
        }
        normalized.push('-');
        normalized.push_str(&part);
    }
    Ok(normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn legacy_text_uses_ecmascript_whitespace_and_empty_maps_resolve_empty() {
        assert_eq!(
            resolve_english(&json!("\u{feff}\u{00a0}kept\u{0085}\u{2028}")).unwrap(),
            "kept\u{0085}"
        );
        for v in [
            Value::Null,
            json!(17),
            json!("\u{feff}\t"),
            json!({}),
            json!({"defaultLocale":"de","values":{"de":"nur Deutsch","en":42}}),
            json!({"values":["",null]}),
        ] {
            assert_eq!(resolve_english(&v).unwrap(), "");
        }
    }

    #[test]
    fn validates_populated_locales_even_when_they_are_not_selected() {
        for values in [
            json!({"en":"yes","jp":"no"}),
            json!({"en":"yes","bad_tag":"no"}),
            json!(["text"]),
        ] {
            assert_eq!(
                resolve_english(&json!({"values":values})),
                Err(DecodeError::InvalidLocale)
            );
        }
        let values = json!({"EN":"first"," en ":"second","jp":"\u{feff}","en-Latn-US":"third"});
        assert_eq!(
            resolve_english(&json!({"values":values})).unwrap(),
            "second"
        );
    }
}
