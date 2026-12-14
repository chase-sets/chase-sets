//! Read-only decode census for the Discovery search-item projection cutover.
//!
//! stdin carries one line per stored Catalog event the projection consumes, in
//! global order: a JSON header `{"type","streamId","globalPosition"}`, a tab,
//! then the stored jsonb text. Each event is planned by the same decoder and
//! envelope the native runner uses. Accepted field values are also checked for
//! the JSON shapes the document builder refuses or matches only for parity (see
//! the backend README). stdout carries one JSON document of counts keyed by
//! event type and class. Payload values, stream identifiers and event
//! identifiers never reach the output; a refusal is described only by the
//! decoder's field name and the top-level JSON shape found there.
use chase_sets_discovery_search_projection::{CatalogTransportEvent, DecodeError};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// The runner's subscription roster (search-projection-runner EVENT_TYPES).
const EVENT_TYPES: [&str; 38] = [
    "catalog.category.created",
    "catalog.category.revised",
    "catalog.category.published",
    "catalog.category.deprecated",
    "catalog.category.archived",
    "catalog.catalog-item.created",
    "catalog.catalog-item.blueprint-assigned",
    "catalog.catalog-item.field-value-set",
    "catalog.catalog-item.field-value-cleared",
    "catalog.catalog-item.category-assigned",
    "catalog.catalog-item.category-removed",
    "catalog.catalog-item.published",
    "catalog.catalog-item.metadata-revised",
    "catalog.catalog-item.display-identity-resolved",
    "catalog.catalog-item.aliases-resolved",
    "catalog.catalog-item.tags-set",
    "catalog.catalog-item.image-urls-set",
    "catalog.catalog-item.product-asset-sets-set",
    "catalog.catalog-item.image-fallback-set",
    "catalog.catalog-item.image-fallback-cleared",
    "catalog.catalog-item.retired",
    "catalog.catalog-item.archived",
    "catalog.blueprint.created",
    "catalog.blueprint.revised",
    "catalog.blueprint.dimensions-set",
    "catalog.field.created",
    "catalog.field.configured",
    "catalog.reference-record.created",
    "catalog.reference-record.revised",
    "catalog.reference-record.published",
    "catalog.reference-record.deprecated",
    "catalog.reference-record.archived",
    "catalog.dimension.created",
    "catalog.dimension.revised",
    "catalog.dimension.option-added",
    "catalog.dimension.option-revised",
    "catalog.dimension.options-reordered",
    "catalog.product-contents.resolved",
];
const FIELD_VALUE_SET: &str = "catalog.catalog-item.field-value-set";
// One stored event never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 8 << 20;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Header {
    #[serde(rename = "type")]
    event_type: String,
    stream_id: String,
    global_position: String,
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

/// The JSON shape of a refused field when it is a top-level payload member.
/// Decoder field names also name nested members and conversions (`line`,
/// `toString`, `number`), which this cannot locate.
fn shape(data: &Value, field: &str) -> &'static str {
    let Some(object) = data.as_object() else {
        return "payload-not-object";
    };
    match object.get(field) {
        None => "not-top-level",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(s)) if s.trim().is_empty() => "blank-text",
        Some(Value::String(_)) => "text",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn outcome(data: &Value, result: Result<(), DecodeError>) -> String {
    match result {
        Ok(()) => "accepted".into(),
        Err(DecodeError::UnknownEvent) => "refused:unknown-event".into(),
        Err(DecodeError::WrongStream) => "refused:wrong-stream".into(),
        Err(DecodeError::InvalidPayload(field)) => {
            format!("refused:{field}:{}", shape(data, field))
        }
    }
}

/// Field-value shapes the backend README asks to census before cutover: an
/// object-valued (non-string) default locale beside a values container, an
/// object or array member inside a values array (both refused by the document
/// builder where the incumbent emits text), and a string-valued values
/// container holding a supplementary character (the incumbent's UTF-16 split,
/// matched only for parity). Values nested deeper are opaque to both engines.
fn value_shapes(data: &Value) -> Vec<&'static str> {
    let mut found = Vec::new();
    let Some(value) = data.get("value").and_then(Value::as_object) else {
        return found;
    };
    let values = value.get("values");
    if values.is_some()
        && value
            .get("defaultLocale")
            .is_some_and(|l| !l.is_string() && !l.is_null())
    {
        found.push("default-locale-not-text");
    }
    match values {
        Some(Value::Array(members)) if members.iter().any(|m| m.is_object() || m.is_array()) => {
            found.push("values-structured-member");
        }
        Some(Value::String(s)) if s.chars().any(|c| u32::from(c) > 0xFFFF) => {
            found.push("values-text-supplementary");
        }
        _ => {}
    }
    found
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    let mut shapes: BTreeMap<&'static str, Class> = BTreeMap::new();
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
        // a caller defect, not a census class. Positions are stored bigints.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or("census input refused")?;
        if header.global_position.parse::<i64>().is_err() {
            return Err("census input refused");
        }
        events += 1;
        // The runner reads every fetched payload, including events it will
        // defer, so a payload its own JSON read cannot parse fails the pass even
        // in an already-quarantined stream. It is classified, not fatal here.
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "refused:unreadable-payload".to_owned(),
            Ok(_) if refused_streams.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => {
                // The same envelope as search-projection-runner/src/envelope.rs.
                let envelope = json!({
                    "type": header.event_type,
                    "streamId": header.stream_id,
                    "globalPosition": header.global_position,
                    "data": data,
                    "timing": {"recordedAt": ""},
                });
                let result = CatalogTransportEvent::try_from(envelope)
                    .map_err(|_| "census input refused")?
                    .plan()
                    .map(|_| ());
                let outcome = outcome(&data, result);
                if outcome == "accepted" && label == FIELD_VALUE_SET {
                    for found in value_shapes(&data) {
                        let class = shapes.entry(found).or_default();
                        class.events += 1;
                        class.streams.insert(header.stream_id.clone());
                    }
                }
                outcome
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
    let shapes: Vec<Value> = shapes
        .into_iter()
        .map(|(shape, class)| {
            json!({"shape": shape, "events": class.events, "streams": class.streams.len() as u64})
        })
        .collect();
    Ok(json!({
        "events": events,
        "refusedStreams": refused_streams.len() as u64,
        "classes": rows,
        "valueShapes": shapes,
    }))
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
        line_at(event_type, stream, "7", data)
    }

    fn line_at(event_type: &str, stream: &str, position: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "globalPosition": position})
        )
    }

    const CATEGORY_CREATED: &str = "catalog.category.created";
    const FIELD_CLEARED: &str = "catalog.catalog-item.field-value-cleared";
    const TAGS_SET: &str = "catalog.catalog-item.tags-set";
    const PUBLISHED: &str = "catalog.catalog-item.published";
    const CONTENTS: &str = "catalog.product-contents.resolved";

    #[test]
    fn counts_accepted_refused_deferred_and_value_shapes_without_values() {
        let input = [
            line(FIELD_VALUE_SET, "catalog.item-zq-secret-a",
                 r#"{"fieldId": "zq-field", "value": "Secret Value"}"#),
            line(FIELD_VALUE_SET, "catalog.item-zq-secret-a",
                 r#"{"fieldId": "f", "value": {"defaultLocale": {"toString": "x"}, "values": ["Foil"]}}"#),
            line(FIELD_VALUE_SET, "catalog.item-zq-secret-b",
                 r#"{"fieldId": "f", "value": {"referenceId": "S", "values": ["Foil", {"toString": "zq-literal"}]}}"#),
            line(FIELD_VALUE_SET, "catalog.item-zq-secret-b",
                 "{\"fieldId\": \"f\", \"value\": {\"values\": \"\u{1F600}\"}}"),
            // A null default locale or scalar members are ordinary.
            line(FIELD_VALUE_SET, "catalog.item-zq-secret-b",
                 r#"{"fieldId": "f", "value": {"defaultLocale": null, "values": ["a", 1, null]}}"#),
            line(FIELD_CLEARED, "catalog.item-zq-secret-c", r#"{"fieldId": 7}"#),
            line(TAGS_SET, "catalog.item-zq-secret-c", r#"{"tags": ["zq-tag"]}"#),
            line(PUBLISHED, "catalog.other-zq-secret-d", "{}"),
            line(CONTENTS, "catalog.product-contents-zq-secret-f", r#"{"lines": "abc"}"#),
            line(TAGS_SET, "catalog.item-zq-secret-g", "[[[["),
            line(TAGS_SET, "catalog.item-zq-secret-g", r#"{"tags": []}"#),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        let classes = report["classes"].as_array().unwrap();
        let class = |event_type: &str, outcome: &str| {
            classes
                .iter()
                .find(|c| c["eventType"] == event_type && c["outcome"] == outcome)
                .cloned()
                .unwrap_or_else(|| panic!("{event_type} {outcome} missing in {report}"))
        };
        assert_eq!(report["events"], 11);
        assert_eq!(class(FIELD_VALUE_SET, "accepted")["events"], 5);
        assert_eq!(
            class(FIELD_CLEARED, "refused:fieldId:number"),
            json!({"eventType": FIELD_CLEARED, "outcome": "refused:fieldId:number", "events": 1, "streams": 1})
        );
        assert_eq!(class(TAGS_SET, "deferred")["events"], 2);
        assert_eq!(class(PUBLISHED, "refused:wrong-stream")["streams"], 1);
        assert_eq!(class(TAGS_SET, "refused:unreadable-payload")["events"], 1);
        assert!(
            classes.iter().any(|c| c["eventType"] == CONTENTS
                && c["outcome"].as_str().unwrap().starts_with("refused:")),
            "{report}"
        );
        // c, d, f and g; a and b are accepted.
        assert_eq!(report["refusedStreams"], 4);
        assert_eq!(
            report["valueShapes"],
            json!([
                {"shape": "default-locale-not-text", "events": 1, "streams": 1},
                {"shape": "values-structured-member", "events": 1, "streams": 1},
                {"shape": "values-text-supplementary", "events": 1, "streams": 1},
            ])
        );
        let sum: u64 = classes.iter().map(|c| c["events"].as_u64().unwrap()).sum();
        assert_eq!(sum, 11);
        let text = report.to_string();
        for fragment in ["Secret", "zq-", "Foil", "\"k\""] {
            assert!(!text.contains(fragment), "{fragment} leaked");
        }
    }

    #[test]
    fn plans_category_writes_with_the_stored_global_position() {
        let created = r#"{"categoryId": "c", "key": "k", "name": "n", "displayOrder": 1}"#;
        let report =
            census(line_at(CATEGORY_CREATED, "catalog.category-c", "42", created).as_bytes())
                .unwrap();
        assert_eq!(report["classes"][0]["outcome"], "accepted", "{report}");
        assert_eq!(report["refusedStreams"], 0);
        assert_eq!(report["valueShapes"], json!([]));
    }

    #[test]
    fn classifies_refused_field_shapes() {
        let data = json!({"n": null, "b": true, "f": 1.5, "s": "x", "w": " ", "a": [], "m": {}});
        for (field, expected) in [
            ("missing", "not-top-level"),
            ("n", "null"),
            ("b", "boolean"),
            ("f", "number"),
            ("s", "text"),
            ("w", "blank-text"),
            ("a", "array"),
            ("m", "object"),
        ] {
            assert_eq!(shape(&data, field), expected, "{field}");
        }
        assert_eq!(shape(&json!([1]), "x"), "payload-not-object");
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
            json!({"type": PUBLISHED, "streamId": "s", "globalPosition": "1", "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        let missing = format!("{}\t{{}}\n", json!({"type": PUBLISHED, "streamId": "s"}));
        assert_eq!(census(missing.as_bytes()), refused);
        assert_eq!(
            census(line_at(PUBLISHED, "catalog.item-s", "1.5", "{}").as_bytes()),
            refused
        );
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(PUBLISHED, "catalog.item-s", "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "refusedStreams": 0, "classes": [], "valueShapes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(PUBLISHED, "catalog.item-s", &big);
        assert_eq!(census(input.as_bytes()), Err("census input refused"));
    }

    #[test]
    fn lists_each_runner_event_type_once() {
        let mut sorted = EVENT_TYPES.to_vec();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), 38);
    }
}
