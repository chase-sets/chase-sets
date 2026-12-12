use std::collections::HashSet;

use serde_json::Value;

pub(crate) fn js_trim(text: &str) -> &str {
    text.trim_matches(|c| {
        matches!(c,
            '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' |
            '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' |
            '\u{205f}' | '\u{3000}' | '\u{feff}'
        )
    })
}

pub(crate) fn array(value: Value) -> Vec<Value> {
    match value {
        Value::Array(values) => values,
        _ => Vec::new(),
    }
}

pub(crate) fn string_array(value: Value) -> Vec<Value> {
    let mut seen = HashSet::new();
    array(value)
        .into_iter()
        .filter(|value| matches!(value, Value::String(text) if seen.insert(text.clone())))
        .collect()
}
