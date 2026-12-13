//! Read-only decode census for the Discovery category projection cutover.
//!
//! stdin carries one JSON line per stored Catalog event the projection
//! consumes: `{"type","streamId","data"}`. Each event is planned by the same
//! decoder the native runner uses. stdout carries one JSON document of counts
//! keyed by event type and outcome class. Payload values, stream identifiers
//! and event identifiers never reach the output; a refusal is described only by
//! the decoder's field name and the JSON shape found there.
use chase_sets_discovery_category_projection::{CatalogTransportEvent, DecodeError};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Read, Write};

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
struct Row {
    #[serde(rename = "type")]
    event_type: String,
    stream_id: String,
    data: Value,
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

fn text_shape(s: &str) -> &'static str {
    let trimmed = s.trim_matches(|c: char| c.is_ascii_whitespace());
    let digits = trimmed.strip_prefix(['+', '-']).unwrap_or(trimmed);
    if trimmed.is_empty() {
        "blank-text"
    } else if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
        "integer-text"
    } else {
        "text"
    }
}

fn outcome(row: &Row, result: Result<(), DecodeError>) -> String {
    match result {
        Ok(()) => "accepted".into(),
        Err(DecodeError::UnknownEvent) => "refused:unknown-event".into(),
        Err(DecodeError::WrongStream) => "refused:wrong-stream".into(),
        Err(DecodeError::InvalidLocale) => "refused:invalid-locale".into(),
        Err(DecodeError::InvalidPayload(field)) => {
            format!("refused:{field}:{}", shape(&row.data, field))
        }
    }
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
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
        let row: Row = serde_json::from_str(&line).map_err(|_| "census input refused")?;
        // Only the projection's own event types are labelled; anything else is
        // a caller defect, not a census class.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == row.event_type)
            .copied()
            .ok_or("census input refused")?;
        let envelope = json!({
            "type": row.event_type,
            "streamId": row.stream_id,
            "data": row.data,
            "timing": {"recordedAt": ""},
        });
        let result = serde_json::from_value::<CatalogTransportEvent>(envelope)
            .map_err(|_| "census input refused")?
            .plan()
            .map(|_| ());
        let accepted = result.is_ok();
        let class = classes.entry((label, outcome(&row, result))).or_default();
        class.events += 1;
        // Only refusals count streams: each refused stream is one the native
        // runner would quarantine.
        if !accepted {
            class.streams.insert(row.stream_id);
        }
        events += 1;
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
    Ok(json!({"events": events, "classes": rows}))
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

    fn run(lines: &[Value]) -> Result<Value, &'static str> {
        let input: String = lines.iter().map(|l| format!("{l}\n")).collect();
        census(input.as_bytes())
    }

    #[test]
    fn counts_accepted_and_refused_classes_without_values() {
        let name = json!({"defaultLocale": "en", "values": {"en": "Secret Name"}});
        let report = run(&[
            json!({"type": "catalog.category.created", "streamId": "catalog.category-zq-secret-a",
                   "data": {"categoryId": "a", "key": "k", "name": name, "displayOrder": 1}}),
            json!({"type": "catalog.category.created", "streamId": "catalog.category-zq-secret-b",
                   "data": {"categoryId": "b", "key": "k", "name": name, "displayOrder": " +7 "}}),
            json!({"type": "catalog.category.revised", "streamId": "catalog.category-zq-secret-b",
                   "data": {"key": "k", "name": name, "displayOrder": "7"}}),
            json!({"type": "catalog.catalog-item.category-removed", "streamId": "catalog.item-zq-secret-c",
                   "data": {}}),
            json!({"type": "catalog.catalog-item.category-assigned", "streamId": "catalog.item-zq-secret-c",
                   "data": {"categoryId": 7}}),
            json!({"type": "catalog.catalog-item.published", "streamId": "catalog.other-zq-secret-d",
                   "data": {}}),
            json!({"type": "catalog.category.created", "streamId": "catalog.category-zq-secret-e",
                   "data": {"categoryId": "e", "key": "k", "name": {"values": {"jp": "x"}}, "displayOrder": 1}}),
        ])
        .unwrap();
        assert_eq!(
            report,
            json!({"events": 7, "classes": [
                {"eventType": "catalog.catalog-item.category-assigned", "outcome": "refused:categoryId:int32", "events": 1, "streams": 1},
                {"eventType": "catalog.catalog-item.category-removed", "outcome": "refused:categoryId:absent", "events": 1, "streams": 1},
                {"eventType": "catalog.catalog-item.published", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
                {"eventType": "catalog.category.created", "outcome": "accepted", "events": 1},
                {"eventType": "catalog.category.created", "outcome": "refused:displayOrder:integer-text", "events": 1, "streams": 1},
                {"eventType": "catalog.category.created", "outcome": "refused:invalid-locale", "events": 1, "streams": 1},
                {"eventType": "catalog.category.revised", "outcome": "refused:displayOrder:integer-text", "events": 1, "streams": 1},
            ]})
        );
        let text = report.to_string();
        for secret in ["Secret Name", "zq-secret", "\"k\""] {
            assert!(!text.contains(secret), "{secret} leaked");
        }
    }

    #[test]
    fn classifies_refused_field_shapes() {
        let data = json!({"n": null, "b": true, "f": 1.5, "o": 2147483648i64, "e": " ", "t": "3.0",
                          "s": "-12", "a": [], "m": {}, "i": -2147483648i64});
        for (field, expected) in [
            ("missing", "absent"),
            ("n", "null"),
            ("b", "boolean"),
            ("f", "fraction"),
            ("o", "integer-out-of-int32"),
            ("e", "blank-text"),
            ("t", "text"),
            ("s", "integer-text"),
            ("a", "array"),
            ("m", "object"),
            ("i", "int32"),
        ] {
            assert_eq!(shape(&data, field), expected, "{field}");
        }
        assert_eq!(shape(&json!([1]), "x"), "payload-not-object");
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let foreign = json!({"type": "catalog.unrelated", "streamId": "s", "data": {}});
        assert_eq!(run(&[foreign]), Err("census input refused"));
        let extra = json!({"type": EVENT_TYPES[0], "streamId": "s", "data": {}, "eventId": "e"});
        assert_eq!(run(&[extra]), Err("census input refused"));
        assert_eq!(census(&b"{}\n"[..]), Err("census input refused"));
        let line = json!({"type": EVENT_TYPES[2], "streamId": "catalog.category-zq-secret-a", "data": {}});
        assert_eq!(
            census(line.to_string().as_bytes()),
            Err("census input refused")
        );
        assert_eq!(run(&[]).unwrap(), json!({"events": 0, "classes": []}));
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = "x".repeat(LINE_LIMIT as usize);
        let line =
            json!({"type": EVENT_TYPES[2], "streamId": "catalog.category-zq-secret-a", "data": {"pad": big}});
        assert_eq!(
            census(format!("{line}\n").as_bytes()),
            Err("census input refused")
        );
    }
}
