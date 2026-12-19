//! Read-only decode census for the Discovery product-alert page cutover.
//!
//! stdin carries one line per stored Discovery fact the projection subscribes
//! to, in global order: a JSON header `{"type","streamId"}`, a tab, then the
//! stored jsonb text. Each fact is planned by the runner's own `plan`. stdout
//! carries one JSON document of counts keyed by event type and outcome class.
//! Payload values and stream and event identifiers never reach the output; a
//! refusal is named only by the planner's own field.
//!
//! Classes:
//! - `accepted`: the native plan issues the incumbent's statement and binds.
//!   The database can still refuse that write (the market side check, a
//!   threshold amount numeric does not parse, a missing required column); the
//!   same statement fails the same way for the incumbent, so both runners
//!   quarantine the stream. The census script counts those with SQL.
//! - `refused:wrong-stream`: a transition outside `discovery.product-alert-`;
//!   both runners quarantine the stream, and the native runner defers that
//!   stream's later facts (`deferred`).
//! - `stalls:<field>`: a non-string field the incumbent may still apply; the
//!   native runner stops the whole group at it until an operator hands it back.
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler, so it neither plans nor quarantines its stream.
use chase_sets_discovery_product_alert_page_runner::{EVENT_TYPES, Refusal, plan};
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// One stored fact never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;
const REFUSED: &str = "census input refused";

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

/// The planner's field as a class label: words joined by hyphens.
fn reason(text: &str) -> String {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn classify(kind: &str, stream: &str, data: Value) -> String {
    let fact = Fact {
        id: String::new(),
        stream: stream.to_owned(),
        version: 1,
        position: 1,
        kind: kind.to_owned(),
        payload: data,
        // Bound as text and parsed by the server; stored times always parse.
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    match plan(&fact) {
        Ok(_) => "accepted".into(),
        Err(Refusal::WrongStream) => "refused:wrong-stream".into(),
        Err(Refusal::Payload) => "stalls:payload".into(),
        Err(Refusal::Field(field)) => format!("stalls:{}", reason(field)),
    }
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    // The runner quarantines a stream on a wrong-stream refusal and defers its
    // later facts, so those are not planned here either.
    let mut refused_streams: HashSet<String> = HashSet::new();
    let mut events = 0u64;
    let mut reader = input.take(LINE_LIMIT + 1);
    let mut line = String::new();
    loop {
        line.clear();
        reader.set_limit(LINE_LIMIT + 1);
        let read = reader.read_line(&mut line).map_err(|_| REFUSED)?;
        if read == 0 {
            break;
        }
        if read as u64 > LINE_LIMIT || !line.ends_with('\n') {
            return Err(REFUSED);
        }
        let (header, payload) = line[..line.len() - 1].split_once('\t').ok_or(REFUSED)?;
        let header = parse_header(header).ok_or(REFUSED)?;
        // Only the projection's own event types are labelled; anything else is
        // a caller defect, not a census class.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or(REFUSED)?;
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
        let counted = outcome != "accepted";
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
            let counted = outcome != "accepted";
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

    const ALERT: &str = "discovery.product-alert-zq-secret-a";

    fn line(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream})
        )
    }

    #[test]
    fn counts_accepted_refused_stalled_and_deferred_classes_without_values() {
        let created = r#"{"alertId": "zq-secret-a", "accountId": "zq-secret-acct", "marketSide": "buy", "thresholdAmount": "12.50", "selectedOptions": [{"zq-secret": 1}]}"#;
        let input = [
            line("discovery.product-alert.created", ALERT, created),
            line("discovery.product-alert.paused", ALERT, "{}"),
            // A transition outside the prefix quarantines the stream; its later facts defer.
            line(
                "discovery.product-alert.resumed",
                "discovery.other-zq-secret-b",
                "{}",
            ),
            line(
                "discovery.product-alert.deleted",
                "discovery.other-zq-secret-b",
                "{}",
            ),
            // A number where the incumbent sends its text stalls the group.
            line(
                "discovery.product-alert.created",
                "discovery.product-alert-zq-secret-c",
                r#"{"alertId": "zq-secret-c", "thresholdAmount": 12.5}"#,
            ),
            line(
                "discovery.product-alert.created",
                "discovery.product-alert-zq-secret-d",
                "[[[[",
            ),
            line(
                "discovery.product-alert.created",
                "discovery.product-alert-zq-secret-e",
                "\"zq-secret\"",
            ),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        let text = report.to_string();
        assert!(!text.contains("zq-secret"), "an identifier or value leaked");
        assert_eq!(
            report,
            json!({"events": 7, "refusedStreams": 1, "classes": [
                {"eventType": "discovery.product-alert.created", "outcome": "accepted", "events": 1},
                {"eventType": "discovery.product-alert.created", "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": "discovery.product-alert.created", "outcome": "native-stalls:unreadable-payload", "events": 1, "streams": 1},
                {"eventType": "discovery.product-alert.created", "outcome": "stalls:thresholdAmount", "events": 1, "streams": 1},
                {"eventType": "discovery.product-alert.deleted", "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": "discovery.product-alert.paused", "outcome": "accepted", "events": 1},
                {"eventType": "discovery.product-alert.resumed", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn a_non_object_payload_on_a_wrong_stream_quarantines_nothing() {
        let input = [
            line(
                "discovery.product-alert.paused",
                "discovery.other-zq-secret-b",
                "[1]",
            ),
            line(
                "discovery.product-alert.paused",
                "discovery.other-zq-secret-b",
                "{}",
            ),
        ]
        .concat();
        assert_eq!(
            census(input.as_bytes()).unwrap(),
            json!({"events": 2, "refusedStreams": 1, "classes": [
                {"eventType": "discovery.product-alert.paused", "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": "discovery.product-alert.paused", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn names_planner_fields_as_labels() {
        assert_eq!(reason("thresholdCurrencyCode"), "thresholdCurrencyCode");
        assert_eq!(reason("a b"), "a-b");
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let refused = Err(REFUSED);
        assert_eq!(
            census(line("discovery.unrelated", ALERT, "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": EVENT_TYPES[0], "streamId": ALERT, "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(EVENT_TYPES[0], ALERT, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "refusedStreams": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(EVENT_TYPES[0], ALERT, &big);
        assert_eq!(census(input.as_bytes()), Err(REFUSED));
    }
}
