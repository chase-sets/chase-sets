use std::collections::HashMap;

use percent_encoding::percent_decode_str;

pub(crate) fn first_values(raw: &str) -> HashMap<String, String> {
    let mut values = HashMap::new();
    for pair in raw.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        values
            .entry(component(key))
            .or_insert_with(|| component(value));
    }
    values
}

// Hono translates + first, then leaves an invalid run of percent-encoded UTF-8
// intact while still decoding independent valid runs.
fn component(raw: &str) -> String {
    let raw = raw.replace('+', " ");
    let escapes = |index: usize| {
        matches!(raw.as_bytes().get(index..index + 3), Some([b'%', hi, lo])
            if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut cursor, mut start) = (0, 0);
    let mut value = String::with_capacity(raw.len());
    while cursor < raw.len() {
        if !escapes(cursor) {
            cursor += 1;
            continue;
        }
        value.push_str(&raw[start..cursor]);
        let run_start = cursor;
        while escapes(cursor) {
            cursor += 3;
        }
        let run = &raw[run_start..cursor];
        match percent_decode_str(run).decode_utf8() {
            Ok(decoded) => value.push_str(&decoded),
            Err(_) => value.push_str(run),
        }
        start = cursor;
    }
    value.push_str(&raw[start..]);
    value
}
