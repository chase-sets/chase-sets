//! Read-only decode census for the Discovery category projection cutover.
//!
//! stdin carries one line per stored Catalog event the projection consumes, in
//! global order: a JSON header `{"type","streamId"}`, a tab, then the stored
//! jsonb text. Each event is planned by the same decoder the native runner
//! uses. stdout carries one JSON document of counts keyed by event type and
//! outcome class. Payload values, stream identifiers and event identifiers never
//! reach the output; a refusal is described only by the decoder's field name and
//! the JSON shape found there.
use chase_sets_discovery_category_projection::{CatalogTransportEvent, DecodeError};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

const EVENT_TYPES: [&str; 11] = [
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
];
// One stored event never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Header {
    #[serde(rename = "type")]
    event_type: String,
    stream_id: String,
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

/// The JSON shape at a refused field, in the terms the incumbent's handling
/// depends on (see category-decode-binding.db.test.ts).
fn shape(data: &Value, field: &str) -> &'static str {
    let Some(object) = data.as_object() else {
        return "payload-not-object";
    };
    match object.get(field) {
        None => "absent",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.fract() != 0.0 => "fraction",
            Some(f) if f >= f64::from(i32::MIN) && f <= f64::from(i32::MAX) => "int32",
            Some(_) => "integer-out-of-int32",
            None => "number-unrepresentable",
        },
        Some(Value::String(s)) => text_shape(s),
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

/// How PostgreSQL's int4 input would read the text the incumbent binds:
/// surrounding whitespace, an optional sign, then decimal, 0x, 0o or 0b digits
/// with single underscores between digits (PostgreSQL 16 and later). Only
/// decimal digits may not start with an underscore; `0x_1` is accepted.
fn text_shape(s: &str) -> &'static str {
    let trimmed = s.trim_matches(|c: char| matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c'));
    if trimmed.is_empty() {
        return "blank-text";
    }
    let (negative, unsigned) = match trimmed.as_bytes()[0] {
        b'-' => (true, &trimmed[1..]),
        b'+' => (false, &trimmed[1..]),
        _ => (false, trimmed),
    };
    let lower = unsigned.get(..2).map(str::to_ascii_lowercase);
    let (radix, digits) = match lower.as_deref() {
        Some("0x") => (16, &unsigned[2..]),
        Some("0o") => (8, &unsigned[2..]),
        Some("0b") => (2, &unsigned[2..]),
        _ => (10, unsigned),
    };
    let bytes = digits.as_bytes();
    if bytes.is_empty() || (radix == 10 && bytes[0] == b'_') || bytes[bytes.len() - 1] == b'_' {
        return "text";
    }
    let mut value: i128 = 0;
    let mut previous_underscore = false;
    for &b in bytes {
        if b == b'_' {
            if previous_underscore {
                return "text";
            }
            previous_underscore = true;
            continue;
        }
        previous_underscore = false;
        let Some(digit) = (b as char).to_digit(radix) else {
            return "text";
        };
        value = (value * i128::from(radix) + i128::from(digit)).min(i128::from(u32::MAX) + 1);
    }
    let value = if negative { -value } else { value };
    if value >= i128::from(i32::MIN) && value <= i128::from(i32::MAX) {
        "integer-text"
    } else {
        "integer-text-out-of-int32"
    }
}

fn outcome(data: &Value, result: Result<(), DecodeError>) -> String {
    match result {
        Ok(()) => "accepted".into(),
        Err(DecodeError::UnknownEvent) => "refused:unknown-event".into(),
        Err(DecodeError::WrongStream) => "refused:wrong-stream".into(),
        Err(DecodeError::InvalidLocale) => "refused:invalid-locale".into(),
        Err(DecodeError::InvalidPayload(field)) => {
            format!("refused:{field}:{}", shape(data, field))
        }
    }
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    // The runner quarantines a stream at its first refusal and defers every
    // later event of that stream, so those are not decoded here either.
    let mut refused_streams: HashSet<String> = HashSet::new();
    let mut events = 0u64;
    let mut reader = input.take(LINE_LIMIT + 1);
    let mut line = String::new();
    loop {
        line.clear();
        reader.set_limit(LINE_LIMIT + 1);
        let read = reader
            .read_line(&mut line)
            .map_err(|_| "census input refused")?;
        if read == 0 {
            break;
        }
        if read as u64 > LINE_LIMIT || !line.ends_with('\n') {
            return Err("census input refused");
        }
        let (header, payload) = line[..line.len() - 1]
            .split_once('\t')
            .ok_or("census input refused")?;
        let header: Header = serde_json::from_str(header).map_err(|_| "census input refused")?;
        // Only the projection's own event types are labelled; anything else is
        // a caller defect, not a census class.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or("census input refused")?;
        events += 1;
        // The runner reads every fetched payload, including events it will
        // defer, so a payload its own JSON read cannot parse fails the pass even
        // in an already-quarantined stream. It is classified, not fatal here.
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "refused:unreadable-payload".to_owned(),
            Ok(_) if refused_streams.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => {
                let envelope = json!({
                    "type": header.event_type,
                    "streamId": header.stream_id,
                    "data": data,
                    "timing": {"recordedAt": ""},
                });
                let result = serde_json::from_value::<CatalogTransportEvent>(envelope)
                    .map_err(|_| "census input refused")?
                    .plan()
                    .map(|_| ());
                outcome(&data, result)
            }
        };
        let accepted = outcome == "accepted";
        if outcome.starts_with("refused:") {
            refused_streams.insert(header.stream_id.clone());
        }
        let class = classes.entry((label, outcome)).or_default();
        class.events += 1;
        if !accepted {
            class.streams.insert(header.stream_id);
        }
    }
    let rows: Vec<Value> = classes
        .into_iter()
        .map(|((event_type, outcome), class)| {
            let mut row = Map::new();
            row.insert("eventType".into(), event_type.into());
            row.insert("outcome".into(), outcome.clone().into());
            row.insert("events".into(), class.events.into());
            if outcome != "accepted" {
                row.insert("streams".into(), (class.streams.len() as u64).into());
            }
            Value::Object(row)
        })
        .collect();
    Ok(json!({"events": events, "refusedStreams": refused_streams.len() as u64, "classes": rows}))
}

fn main() -> Result<(), &'static str> {
    let report = census(io::stdin().lock())?;
    let mut out = io::stdout().lock();
    serde_json::to_writer(&mut out, &report).map_err(|_| "census output failed")?;
    out.write_all(b"\n").map_err(|_| "census output failed")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream})
        )
    }

    #[test]
    fn counts_accepted_refused_and_deferred_classes_without_values() {
        let name = r#"{"defaultLocale": "en", "values": {"en": "Secret Name"}}"#;
        let input = [
            line(EVENT_TYPES[0], "catalog.category-zq-secret-a",
                 &format!(r#"{{"categoryId": "a", "key": "k", "name": {name}, "displayOrder": 1}}"#)),
            line(EVENT_TYPES[0], "catalog.category-zq-secret-b",
                 &format!(r#"{{"categoryId": "b", "key": "k", "name": {name}, "displayOrder": " +7 "}}"#)),
            line(EVENT_TYPES[1], "catalog.category-zq-secret-b",
                 &format!(r#"{{"key": "k", "name": {name}, "displayOrder": 3}}"#)),
            line(EVENT_TYPES[2], "catalog.category-zq-secret-b", "{}"),
            line(EVENT_TYPES[7], "catalog.item-zq-secret-c", "{}"),
            line(EVENT_TYPES[6], "catalog.item-zq-secret-d", r#"{"categoryId": 7}"#),
            line(EVENT_TYPES[8], "catalog.other-zq-secret-e", "{}"),
            line(EVENT_TYPES[0], "catalog.category-zq-secret-f",
                 r#"{"categoryId": "f", "key": "k", "name": {"values": {"jp": "x"}}, "displayOrder": 1}"#),
            line(EVENT_TYPES[2], "catalog.category-zq-secret-g", "[[[[[[[[[["),
            line(EVENT_TYPES[2], "catalog.category-zq-secret-g", "{}"),
            // Unreadable after its stream is quarantined: the runner still reads it.
            line(EVENT_TYPES[2], "catalog.category-zq-secret-b", "[["),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        assert_eq!(
            report,
            json!({"events": 11, "refusedStreams": 6, "classes": [
                {"eventType": "catalog.catalog-item.category-assigned", "outcome": "refused:categoryId:int32", "events": 1, "streams": 1},
                {"eventType": "catalog.catalog-item.category-removed", "outcome": "refused:categoryId:absent", "events": 1, "streams": 1},
                {"eventType": "catalog.catalog-item.published", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
                {"eventType": "catalog.category.created", "outcome": "accepted", "events": 1},
                {"eventType": "catalog.category.created", "outcome": "refused:displayOrder:integer-text", "events": 1, "streams": 1},
                {"eventType": "catalog.category.created", "outcome": "refused:invalid-locale", "events": 1, "streams": 1},
                {"eventType": "catalog.category.published", "outcome": "deferred", "events": 2, "streams": 2},
                {"eventType": "catalog.category.published", "outcome": "refused:unreadable-payload", "events": 2, "streams": 2},
                {"eventType": "catalog.category.revised", "outcome": "deferred", "events": 1, "streams": 1},
            ]})
        );
        let text = report.to_string();
        for fragment in ["Secret Name", "zq-secret", "\"k\""] {
            assert!(!text.contains(fragment), "input fragment {fragment} reached the report");
        }
    }

    #[test]
    fn classifies_refused_field_shapes() {
        let data = json!({"n": null, "b": true, "f": 1.5, "o": 2147483648i64, "a": [], "m": {}, "i": -2147483648i64});
        for (field, expected) in [
            ("missing", "absent"),
            ("n", "null"),
            ("b", "boolean"),
            ("f", "fraction"),
            ("o", "integer-out-of-int32"),
            ("a", "array"),
            ("m", "object"),
            ("i", "int32"),
        ] {
            assert_eq!(shape(&data, field), expected, "{field}");
        }
        assert_eq!(shape(&json!([1]), "x"), "payload-not-object");
    }

    #[test]
    fn reads_integer_text_as_postgresql_int4_input_does() {
        for (text, expected) in [
            (" +007 ", "integer-text"),
            ("\x0b-12\t", "integer-text"),
            ("1_000", "integer-text"),
            ("0x7FFFFFFF", "integer-text"),
            ("-0x80000000", "integer-text"),
            ("0o17", "integer-text"),
            ("0B101", "integer-text"),
            ("2147483647", "integer-text"),
            ("2147483648", "integer-text-out-of-int32"),
            ("-2147483649", "integer-text-out-of-int32"),
            ("99999999999999999999999", "integer-text-out-of-int32"),
            ("", "blank-text"),
            (" \t", "blank-text"),
            ("3.0", "text"),
            ("1__0", "text"),
            ("_1", "text"),
            ("1_", "text"),
            ("0x", "text"),
            ("0x_1", "integer-text"),
            ("0o_17", "integer-text"),
            ("0B_1", "integer-text"),
            ("0x_", "text"),
            ("0x__1", "text"),
            ("+", "text"),
            ("--1", "text"),
            ("0b2", "text"),
            ("\u{a0}1", "text"),
        ] {
            assert_eq!(text_shape(text), expected, "{text:?}");
        }
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let refused = Err("census input refused");
        assert_eq!(
            census(line("catalog.unrelated", "s", "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": EVENT_TYPES[0], "streamId": "s", "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(EVENT_TYPES[2], "catalog.category-s", "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "refusedStreams": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(EVENT_TYPES[2], "catalog.category-s", &big);
        assert_eq!(census(input.as_bytes()), Err("census input refused"));
    }
}
