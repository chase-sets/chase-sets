//! Read-only decode census for the Discovery item-detail cutover.
//!
//! stdin carries one line per stored Catalog fact the projection subscribes
//! to, in global order: a JSON header `{"type","streamId"}`, a tab, then the
//! stored jsonb text. Each fact is planned by the decoder the native runner
//! uses. stdout carries one JSON document of counts keyed by event type and
//! outcome class. Payload values and stream and event identifiers never reach
//! the output; a refusal is named only by the decoder's own reason.
//!
//! Classes:
//! - `accepted`: the native plan reproduces the incumbent's writes.
//! - `unhandled`: a subscribed category lifecycle fact both runners read past.
//! - `refused:wrong-stream`: both runners quarantine the stream; the native
//!   runner defers that stream's later facts (`deferred`).
//! - `stalls:<reason>`: the native runner stops the whole group at this fact
//!   until an operator hands it back (see the README for what the incumbent
//!   does with each shape).
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: a payload that is not an object
//!   stops both page reads before any handler, so it neither plans nor
//!   quarantines its stream.
use chase_sets_discovery_item_detail_runner::{EVENT_TYPES, Refusal, UNHANDLED, plan};
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// One stored fact never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;

struct Header {
    event_type: String,
    stream_id: String,
}

/// Exactly `{"type": string, "streamId": string}`.
fn parse_header(text: &str) -> Option<Header> {
    let Value::Object(map) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    if map.len() != 2 {
        return None;
    }
    Some(Header {
        event_type: map.get("type")?.as_str()?.to_owned(),
        stream_id: map.get("streamId")?.as_str()?.to_owned(),
    })
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

/// The decoder's reason as a class label: lowercase words joined by hyphens.
fn reason(text: &str) -> String {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn classify(kind: &str, stream: &str, data: Value) -> String {
    if UNHANDLED.contains(&kind) {
        return "unhandled".into();
    }
    let fact = Fact {
        id: String::new(),
        stream: stream.to_owned(),
        version: 1,
        position: 1,
        kind: kind.to_owned(),
        payload: data,
        // Only bound as text; it cannot refuse.
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    match plan(&fact) {
        Ok(_) => "accepted".into(),
        Err(Refusal::WrongStream) => "refused:wrong-stream".into(),
        Err(Refusal::Payload(why)) => format!("stalls:{}", reason(why)),
    }
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    // The runner quarantines a stream on a wrong-stream refusal and defers its
    // later facts, so those are not decoded here either.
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
        let header = parse_header(header).ok_or("census input refused")?;
        // Only the projection's own event types are labelled; anything else is
        // a caller defect, not a census class.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or("census input refused")?;
        events += 1;
        let outcome = match serde_json::from_str::<Value>(payload) {
            // The native page read fails the pass on it, in any stream.
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            // Both page reads refuse it before any handler, in any stream, so
            // it is never planned and quarantines nothing.
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object".to_owned(),
            Ok(_) if refused_streams.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => classify(label, &header.stream_id, data),
        };
        if outcome == "refused:wrong-stream" {
            refused_streams.insert(header.stream_id.clone());
        }
        let counted = !matches!(outcome.as_str(), "accepted" | "unhandled");
        let class = classes.entry((label, outcome)).or_default();
        class.events += 1;
        if counted {
            class.streams.insert(header.stream_id);
        }
    }
    let rows: Vec<Value> = classes
        .into_iter()
        .map(|((event_type, outcome), class)| {
            let mut row = Map::new();
            row.insert("eventType".into(), event_type.into());
            let counted = !matches!(outcome.as_str(), "accepted" | "unhandled");
            row.insert("outcome".into(), outcome.into());
            row.insert("events".into(), class.events.into());
            if counted {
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

    const ITEM: &str = "catalog.item-zq-secret-a";

    fn line(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream})
        )
    }

    #[test]
    fn counts_accepted_unhandled_refused_stalled_and_deferred_classes_without_values() {
        let created = r#"{"itemId": "zq-secret-a", "title": "Secret Title", "description": "d"}"#;
        let input = [
            line("catalog.catalog-item.created", ITEM, created),
            line(
                "catalog.catalog-item.tags-set",
                ITEM,
                r#"{"tags": ["zq-secret-tag"]}"#,
            ),
            line(
                "catalog.category.published",
                "catalog.category-zq-secret-c",
                "{}",
            ),
            // A wrong stream quarantines it; its later facts defer.
            line(
                "catalog.catalog-item.tags-set",
                "catalog.other-zq-secret-b",
                r#"{"tags": []}"#,
            ),
            line(
                "catalog.catalog-item.tags-set",
                "catalog.other-zq-secret-b",
                r#"{"tags": []}"#,
            ),
            // An array where the incumbent binds a value stalls the group.
            line(
                "catalog.catalog-item.blueprint-assigned",
                "catalog.item-zq-secret-d",
                r#"{"blueprintId": ["zq-secret-bp"]}"#,
            ),
            line(
                "catalog.catalog-item.created",
                "catalog.item-zq-secret-e",
                "[[[[",
            ),
            line(
                "catalog.catalog-item.created",
                "catalog.item-zq-secret-f",
                "\"zq-secret\"",
            ),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        let text = report.to_string();
        for fragment in ["Secret Title", "zq-secret"] {
            assert!(!text.contains(fragment), "{fragment} leaked");
        }
        let classes = report["classes"].as_array().unwrap();
        let find = |event: &str, outcome: &str| {
            classes
                .iter()
                .find(|c| c["eventType"] == event && c["outcome"] == outcome)
                .cloned()
        };
        assert_eq!(report["events"], 8);
        assert_eq!(report["refusedStreams"], 1);
        assert_eq!(
            find("catalog.catalog-item.created", "accepted"),
            Some(
                json!({"eventType": "catalog.catalog-item.created", "outcome": "accepted", "events": 1})
            )
        );
        assert!(find("catalog.catalog-item.tags-set", "accepted").is_some());
        assert_eq!(
            find("catalog.category.published", "unhandled"),
            Some(
                json!({"eventType": "catalog.category.published", "outcome": "unhandled", "events": 1})
            )
        );
        assert_eq!(
            find("catalog.catalog-item.tags-set", "refused:wrong-stream"),
            Some(
                json!({"eventType": "catalog.catalog-item.tags-set", "outcome": "refused:wrong-stream", "events": 1, "streams": 1})
            )
        );
        assert_eq!(
            find("catalog.catalog-item.tags-set", "deferred"),
            Some(
                json!({"eventType": "catalog.catalog-item.tags-set", "outcome": "deferred", "events": 1, "streams": 1})
            )
        );
        let stalled: Vec<&Value> = classes
            .iter()
            .filter(|c| c["outcome"].as_str().unwrap().starts_with("stalls:"))
            .collect();
        assert_eq!(
            stalled,
            [
                &json!({"eventType": "catalog.catalog-item.blueprint-assigned", "outcome": "stalls:array-bind", "events": 1, "streams": 1})
            ]
        );
        assert!(
            find(
                "catalog.catalog-item.created",
                "native-stalls:unreadable-payload"
            )
            .is_some()
        );
        assert!(
            find(
                "catalog.catalog-item.created",
                "incumbent-stalls:payload-not-object"
            )
            .is_some()
        );
    }

    #[test]
    fn a_non_object_payload_on_a_wrong_stream_quarantines_nothing() {
        // Both page reads stop at the array before planning it, so the
        // stream's later fact is planned, not deferred.
        let input = [
            line(
                "catalog.catalog-item.tags-set",
                "catalog.other-zq-secret-b",
                "[1]",
            ),
            line(
                "catalog.catalog-item.tags-set",
                "catalog.other-zq-secret-b",
                r#"{"tags": []}"#,
            ),
        ]
        .concat();
        assert_eq!(
            census(input.as_bytes()).unwrap(),
            json!({"events": 2, "refusedStreams": 1, "classes": [
                {"eventType": "catalog.catalog-item.tags-set", "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": "catalog.catalog-item.tags-set", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn names_decoder_reasons_as_labels() {
        assert_eq!(reason("localized text"), "localized-text");
        assert_eq!(reason("array bind"), "array-bind");
        assert_eq!(reason("optionIds"), "optionIds");
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let refused = Err("census input refused");
        assert_eq!(
            census(line("catalog.unrelated", ITEM, "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": EVENT_TYPES[0], "streamId": ITEM, "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(EVENT_TYPES[0], ITEM, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "refusedStreams": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(EVENT_TYPES[0], ITEM, &big);
        assert_eq!(census(input.as_bytes()), Err("census input refused"));
    }
}
