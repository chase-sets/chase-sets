//! Read-only decode census for the Inventory channel stock allocation cutover.
//!
//! stdin carries one line per stored `inventory.channel-stock-allocation.set`
//! fact on an `inventory.` stream, in global order: a JSON header
//! `{"type","streamId"}`, a tab, then the stored jsonb text. Each fact is
//! planned by the decoder the native runner uses. stdout carries one JSON
//! document of counts keyed by event type and outcome class. Payload values and
//! stream and event identifiers never reach the output; a refusal is named only
//! by the decoder's own reason.
//!
//! Classes:
//! - `accepted`: the native plan binds what the incumbent handler binds. A
//!   value PostgreSQL then refuses (a timestamp it cannot read, a `mode`
//!   outside the CHECK, a missing column) fails both runners' upsert alike; the
//!   census script counts those in SQL, since planning binds cannot see them.
//! - `zone-dependent:set-at`: accepted, but `setAt` is a string without a UTC
//!   designator or offset, so PostgreSQL reads it in the session's `TimeZone`;
//!   the two runtimes agree only while their roles share one.
//! - `stalls:<reason>`: the native runner stops the whole group at this fact
//!   until an operator hands it back (see the README for what the incumbent
//!   does with each shape).
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: a payload that is not an object
//!   stops both runners before any write.
use chase_sets_inventory_channel_allocation_projection::Refusal;
use chase_sets_inventory_channel_allocation_runner::{EVENT_TYPES, statement};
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

/// The decoder's reason as a class label: words joined by hyphens.
fn reason(text: &str) -> String {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

/// Whether a timestamp string ends in a UTC designator or a numeric offset
/// (`Z`, `+hh`, `+hhmm` or `+hh:mm`) after a time of day, which fixes its
/// instant regardless of the session's `TimeZone`. A zone name such as `UTC`
/// is reported as zone-dependent; that errs toward review. The check is
/// lexical: whether PostgreSQL can read the value at all is counted in SQL.
fn zoned(text: &str) -> bool {
    let text = text.trim_end();
    let has_time = |rest: &str| rest.contains(':');
    if let Some(rest) = text.strip_suffix(['Z', 'z']) {
        return has_time(rest);
    }
    let bytes = text.as_bytes();
    let digits = |s: &[u8]| !s.is_empty() && s.iter().all(u8::is_ascii_digit);
    let n = bytes.len();
    // The offset's sign position for +hh, +hhmm and +hh:mm.
    let sign_at = [
        (n >= 3 && digits(&bytes[n - 2..])).then(|| n - 3),
        (n >= 5 && digits(&bytes[n - 4..])).then(|| n - 5),
        (n >= 6 && digits(&bytes[n - 5..n - 3]) && bytes[n - 3] == b':' && digits(&bytes[n - 2..]))
            .then(|| n - 6),
    ];
    sign_at
        .into_iter()
        .flatten()
        .any(|i| matches!(bytes[i], b'+' | b'-') && has_time(&text[..i]))
}
fn classify(kind: &str, stream: &str, data: Value) -> String {
    let set_at = data.get("setAt").and_then(Value::as_str).map(zoned);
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
    match statement(&fact) {
        Ok(Some(_)) if set_at == Some(false) => "zone-dependent:set-at".into(),
        Ok(Some(_)) => "accepted".into(),
        // Only the subscribed type reaches here, and it always plans.
        Ok(None) => "stalls:unplanned".into(),
        Err(Refusal::Data) => "incumbent-stalls:payload-not-object".into(),
        Err(Refusal::ArrayBind(member)) => format!("stalls:array-bind-{}", reason(member)),
        Err(Refusal::ObjectBind(member)) => format!("stalls:object-bind-{}", reason(member)),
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
        let (header, payload) = line[..line.len() - 1]
            .split_once('\t')
            .ok_or("census input refused")?;
        let header = parse_header(header).ok_or("census input refused")?;
        // Only the projection's own event type on its own streams is labelled;
        // anything else is a caller defect, not a census class.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or("census input refused")?;
        if !header.stream_id.starts_with("inventory.") {
            return Err("census input refused");
        }
        events += 1;
        let outcome = match serde_json::from_str::<Value>(payload) {
            // The native page read fails the pass on it.
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            Ok(data) => classify(label, &header.stream_id, data),
        };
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

    const SET: &str = EVENT_TYPES[0];
    const STREAM: &str = "inventory.channel-stock-allocation-zq-secret-a";

    fn line(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream})
        )
    }

    fn set(stream: &str, set_at: &str) -> String {
        line(
            SET,
            stream,
            &format!(
                r#"{{"accountId": "zq-secret-acct", "inventoryItemId": "zq-secret-item", "mode": "shared-pool", "partitions": [{{"channel": "zq-secret-ch", "quantity": 1.0}}], "setAt": {set_at}}}"#
            ),
        )
    }

    #[test]
    fn counts_accepted_zone_dependent_stalled_and_whole_pass_classes_without_values() {
        let input = [
            set(STREAM, r#""2026-12-01T00:00:00.000Z""#),
            set(STREAM, r#""2026-12-01T00:00:00.123456+05:30""#),
            set(STREAM, "null"),
            set("inventory.zq-secret-b", r#""2026-12-02 00:00:00""#),
            // An array where the incumbent binds a value stalls the group.
            line(
                SET,
                "inventory.zq-secret-c",
                r#"{"accountId": ["zq-secret-acct"], "mode": "shared-pool"}"#,
            ),
            // So does an object whose text depends on member order.
            line(
                SET,
                "inventory.zq-secret-f",
                r#"{"inventoryItemId": {"zq-a": "zq-secret-1", "zq-b": 2}, "mode": "shared-pool"}"#,
            ),
            line(SET, "inventory.zq-secret-d", "[[[["),
            line(SET, "inventory.zq-secret-e", "\"zq-secret\""),
            line(SET, "inventory.zq-secret-e", "[1]"),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        assert!(!report.to_string().contains("zq-secret"), "a value leaked");
        assert_eq!(
            report,
            json!({"events": 9, "classes": [
                {"eventType": SET, "outcome": "accepted", "events": 3},
                {"eventType": SET, "outcome": "incumbent-stalls:payload-not-object", "events": 2, "streams": 1},
                {"eventType": SET, "outcome": "native-stalls:unreadable-payload", "events": 1, "streams": 1},
                {"eventType": SET, "outcome": "stalls:array-bind-accountId", "events": 1, "streams": 1},
                {"eventType": SET, "outcome": "stalls:object-bind-inventoryItemId", "events": 1, "streams": 1},
                {"eventType": SET, "outcome": "zone-dependent:set-at", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn recognizes_a_utc_designator_or_numeric_offset() {
        for zoned_text in [
            "2026-12-01T00:00:00Z",
            "2026-12-01T00:00:00.000z",
            "2026-12-01 00:00:00+00",
            "2026-12-01 00:00:00-0530",
            "2026-12-01 00:00:00+05:30",
        ] {
            assert!(zoned(zoned_text), "{zoned_text}");
        }
        for zoneless in [
            "2026-12-01T00:00:00",
            "2026-12-01",
            "2026-12-01 00:00:00.5",
            "2026-12-01 00:00:00 UTC",
            "00:00:00Z-",
            "not a date",
            "",
        ] {
            assert!(!zoned(zoneless), "{zoneless}");
        }
    }

    #[test]
    fn names_decoder_reasons_as_labels() {
        assert_eq!(reason("inventoryItemId"), "inventoryItemId");
        assert_eq!(reason("array bind"), "array-bind");
    }

    #[test]
    fn refuses_foreign_types_streams_malformed_and_unterminated_input() {
        let refused = Err("census input refused");
        assert_eq!(
            census(line("inventory.unrelated", STREAM, "{}").as_bytes()),
            refused
        );
        assert_eq!(
            census(line(SET, "catalog.zq-secret", "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": SET, "streamId": STREAM, "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(SET, STREAM, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(SET, STREAM, &big);
        assert_eq!(census(input.as_bytes()), Err("census input refused"));
    }
}
