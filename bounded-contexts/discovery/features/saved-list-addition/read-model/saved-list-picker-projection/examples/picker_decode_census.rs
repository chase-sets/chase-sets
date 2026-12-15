//! Read-only decode census for the Discovery Saved List picker cutover.
//!
//! stdin carries one line per stored Collections event the projection consumes,
//! in global order: a JSON header `{"type","streamId","streamVersion"}` (the
//! version as bigint text), a tab, then the stored jsonb text. Each event is
//! planned by the same envelope rule and decoder the native runner uses. stdout
//! carries one JSON document of counts keyed by event type and outcome class.
//! Payload values, stream identifiers and event identifiers never reach the
//! output; a refusal is described only by the field name and the JSON shape
//! found there.
//!
//! Two classes stop a whole projection rather than one stream, so they are
//! counted apart from refusals: `native-stalls:unreadable-payload` (the native
//! runner's page read cannot parse it) and `incumbent-stalls:payload-not-object`
//! (the incumbent's page read requires an object; the native runner plans it).
use chase_sets_discovery_saved_list_picker_projection::{Event, Refusal, Timing, plan};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// saved-list-picker-runner/src/lib.rs EVENT_TYPES; the census script's test
// keeps its own list equal to this one.
const EVENT_TYPES: [&str; 9] = [
    "collections.saved-list.created",
    "collections.saved-list.details-changed",
    "collections.saved-list.archived",
    "collections.saved-list.visibility-changed",
    "collections.saved-list.cover-changed",
    "collections.saved-list.line-added",
    "collections.saved-list.line-changed",
    "collections.saved-list.line-removed",
    "collections.saved-list.line-reordered",
];
// One stored event never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Header {
    #[serde(rename = "type")]
    event_type: String,
    stream_id: String,
    stream_version: String,
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

/// The JSON shape at a refused field, in the terms the incumbent's binding
/// depends on: text columns coerce scalars, typed parameters parse their text.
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
/// Same reading as category_decode_census.rs.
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

/// The runner's envelope (saved-list-picker-runner/src/envelope.rs) refuses a
/// stream version outside int4 before the decoder sees the event.
fn version(text: &str) -> Result<Result<i32, ()>, &'static str> {
    let wide: i64 = text.parse().map_err(|_| "census input refused")?;
    Ok(i32::try_from(wide).map_err(|_| ()))
}

fn classify(header: &Header, data: Value) -> Result<String, &'static str> {
    let Ok(stream_version) = version(&header.stream_version)? else {
        return Ok("refused:streamVersion:integer-out-of-int32".into());
    };
    let event = Event {
        event_type: header.event_type.clone(),
        stream_id: header.stream_id.clone(),
        stream_version,
        data,
        // Only the touch facts' changedAt fallback reads it; it cannot refuse.
        timing: Timing {
            recorded_at: String::new(),
        },
    };
    Ok(match plan(&event) {
        Ok(Some(_)) => "accepted".into(),
        // Every census type has a statement; a type without one is a caller defect.
        Ok(None) => return Err("census input refused"),
        Err(Refusal::WrongStream) => "refused:wrong-stream".into(),
        Err(Refusal::InvalidField(field)) => {
            format!("refused:{field}:{}", shape(&event.data, field))
        }
    })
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
        // A malformed version is a caller defect even in a quarantined stream.
        let _ = version(&header.stream_version)?;
        events += 1;
        // The runner reads every fetched payload, including events it will
        // defer, so a payload its own JSON read cannot parse fails the pass even
        // in an already-quarantined stream; it quarantines nothing. Likewise the
        // incumbent's page read refuses a non-object payload before any
        // handler, in any stream. Both are classified, not fatal here.
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            Ok(data) if !data.is_object() => {
                // The native runner still plans it, and quarantines its stream
                // if the plan refuses, so later events are deferred there.
                if !refused_streams.contains(&header.stream_id)
                    && classify(&header, data)?.starts_with("refused:")
                {
                    refused_streams.insert(header.stream_id.clone());
                }
                "incumbent-stalls:payload-not-object".to_owned()
            }
            Ok(_) if refused_streams.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => classify(&header, data)?,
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

    const LIST: &str = "collections.saved-list-zq-secret-a";

    fn line(event_type: &str, stream: &str, version: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "streamVersion": version})
        )
    }

    #[test]
    fn counts_accepted_refused_and_deferred_classes_without_values() {
        let created = r#"{"ownerAccountId": "zq-secret-acct", "title": "Secret Title", "createdAt": "2026-01-01T00:00:00Z"}"#;
        let input = [
            line(EVENT_TYPES[0], LIST, "1", created),
            line(EVENT_TYPES[5], LIST, "2",
                 r#"{"lineId": "zq-secret-line", "trackedQuantity": 2, "addedAt": "2026-01-01T00:00:00Z"}"#),
            // A touch fact without changedAt falls back to the recorded time.
            line(EVENT_TYPES[3], LIST, "3", "{}"),
            line(EVENT_TYPES[0], "collections.saved-list-zq-secret-b", "1",
                 r#"{"ownerAccountId": 7, "title": "Secret Title", "createdAt": "2026-01-01T00:00:00Z"}"#),
            line(EVENT_TYPES[1], "collections.saved-list-zq-secret-b", "2", r#"{"title": "t", "changedAt": "c"}"#),
            line(EVENT_TYPES[6], "collections.saved-list-zq-secret-c", "4",
                 r#"{"lineId": "l", "trackedQuantity": " +3 ", "changedAt": "c"}"#),
            line(EVENT_TYPES[2], "collections.other-zq-secret-d", "1", r#"{"archivedAt": "a"}"#),
            line(EVENT_TYPES[4], "collections.saved-list-zq-secret-e", "1", r#"{"changedAt": false}"#),
            line(EVENT_TYPES[7], "collections.saved-list-zq-secret-f", "2147483648", r#"{"lineId": "l", "changedAt": "c"}"#),
            // Unreadable stalls the native pass but quarantines nothing.
            line(EVENT_TYPES[8], "collections.saved-list-zq-secret-g", "1", "[[[[[[[[[["),
            line(EVENT_TYPES[8], "collections.saved-list-zq-secret-g", "2", "{}"),
            // Unreadable after its stream is quarantined: the runner still reads it.
            line(EVENT_TYPES[8], "collections.saved-list-zq-secret-b", "3", "[["),
            // Non-object payloads stall the incumbent; natively a touch fact is
            // planned with its recorded time and a line fact is refused.
            line(EVENT_TYPES[4], "collections.saved-list-zq-secret-h", "1", "[]"),
            line(EVENT_TYPES[4], "collections.saved-list-zq-secret-h", "2", "{}"),
            line(EVENT_TYPES[5], "collections.saved-list-zq-secret-i", "1", "\"zq-secret\""),
            line(EVENT_TYPES[4], "collections.saved-list-zq-secret-i", "2", "{}"),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        assert_eq!(
            report,
            json!({"events": 16, "refusedStreams": 6, "classes": [
                {"eventType": "collections.saved-list.archived", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.cover-changed", "outcome": "accepted", "events": 1},
                {"eventType": "collections.saved-list.cover-changed", "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.cover-changed", "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.cover-changed", "outcome": "refused:changedAt:boolean", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.created", "outcome": "accepted", "events": 1},
                {"eventType": "collections.saved-list.created", "outcome": "refused:ownerAccountId:int32", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.details-changed", "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.line-added", "outcome": "accepted", "events": 1},
                {"eventType": "collections.saved-list.line-added", "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.line-changed", "outcome": "refused:trackedQuantity:integer-text", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.line-removed", "outcome": "refused:streamVersion:integer-out-of-int32", "events": 1, "streams": 1},
                {"eventType": "collections.saved-list.line-reordered", "outcome": "accepted", "events": 1},
                {"eventType": "collections.saved-list.line-reordered", "outcome": "native-stalls:unreadable-payload", "events": 2, "streams": 2},
                {"eventType": "collections.saved-list.visibility-changed", "outcome": "accepted", "events": 1},
            ]})
        );
        let text = report.to_string();
        for fragment in ["Secret Title", "zq-secret"] {
            assert!(!text.contains(fragment), "{fragment} leaked");
        }
    }

    #[test]
    fn checks_the_stream_version_before_the_stream_and_fields() {
        let header = |stream: &str, version: &str| Header {
            event_type: EVENT_TYPES[0].into(),
            stream_id: stream.into(),
            stream_version: version.into(),
        };
        let wide = header("collections.other-s", "-2147483649");
        assert_eq!(
            classify(&wide, json!({})).unwrap(),
            "refused:streamVersion:integer-out-of-int32"
        );
        let foreign = header("collections.other-s", "-2147483648");
        assert_eq!(
            classify(&foreign, json!({})).unwrap(),
            "refused:wrong-stream"
        );
        let missing = header(LIST, "2147483647");
        assert_eq!(
            classify(&missing, json!({})).unwrap(),
            "refused:ownerAccountId:absent"
        );
    }

    #[test]
    fn classifies_refused_field_shapes() {
        let data = json!({"n": null, "b": true, "f": 1.5, "o": 2147483648i64, "a": [], "m": {}, "i": -2147483648i64, "t": "0x10"});
        for (field, expected) in [
            ("missing", "absent"),
            ("n", "null"),
            ("b", "boolean"),
            ("f", "fraction"),
            ("o", "integer-out-of-int32"),
            ("a", "array"),
            ("m", "object"),
            ("i", "int32"),
            ("t", "integer-text"),
        ] {
            assert_eq!(shape(&data, field), expected, "{field}");
        }
        assert_eq!(shape(&json!([1]), "x"), "payload-not-object");
        for (text, expected) in [
            (" +007 ", "integer-text"),
            ("1_000", "integer-text"),
            ("2147483648", "integer-text-out-of-int32"),
            ("", "blank-text"),
            ("3.0", "text"),
            ("_1", "text"),
            ("0x_1", "integer-text"),
        ] {
            assert_eq!(text_shape(text), expected, "{text:?}");
        }
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let refused = Err("census input refused");
        assert_eq!(
            census(line("collections.unrelated", LIST, "1", "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": EVENT_TYPES[3], "streamId": LIST, "streamVersion": "1", "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        let numeric = format!(
            "{}\t{{}}\n",
            json!({"type": EVENT_TYPES[3], "streamId": LIST, "streamVersion": 1})
        );
        assert_eq!(census(numeric.as_bytes()), refused);
        for version in ["", "1.0", "x", "99999999999999999999"] {
            assert_eq!(
                census(line(EVENT_TYPES[3], LIST, version, "{}").as_bytes()),
                refused,
                "{version:?}"
            );
        }
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(EVENT_TYPES[3], LIST, "1", "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "refusedStreams": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(EVENT_TYPES[3], LIST, "1", &big);
        assert_eq!(census(input.as_bytes()), Err("census input refused"));
    }
}
