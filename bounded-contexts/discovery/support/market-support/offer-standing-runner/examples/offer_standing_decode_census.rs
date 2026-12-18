//! Read-only decode census for the Discovery offer-standing cutover.
//!
//! stdin carries one line per stored Marketplace availability fact the
//! projection subscribes to, in global order: a JSON header
//! `{"type","streamId"}`, a tab, then the stored jsonb text. Each fact runs
//! through the native `project` against a transaction that reports no
//! standing change, so only the fact's own decoding is exercised and nothing
//! is read or written. stdout carries one JSON document of counts keyed by
//! event type and outcome class. Payload values and stream and event
//! identifiers never reach the output.
//!
//! Classes:
//! - `accepted`: the native runner binds the incumbent's standing upsert.
//!   Which offer rows it then loads depends on Discovery state; the census
//!   script counts those rows with SQL.
//! - `stalls:accountId`: a missing or non-string account id. The incumbent
//!   writes standing for the account `undefined` (or the number's text); the
//!   native runner stops the whole group at it until an operator hands it back.
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler.
use chase_sets_discovery_offer_standing::{
    Effect, Event, Failure, StandingTransaction, Timing, project,
};
use chase_sets_discovery_offer_standing_runner::EVENT_TYPES;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::io::{self, BufRead, Write};
use std::pin::pin;
use std::task::{Context, Poll, Waker};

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

/// Reports every standing as unchanged, so `project` returns right after the
/// fact's own decoding and never pages offers or records a patch.
struct Unchanged;

impl StandingTransaction for Unchanged {
    type Error = ();

    async fn update(
        &mut self,
        _sql: &'static str,
        _account: &str,
        _away: bool,
        _version: i32,
    ) -> Result<bool, ()> {
        Ok(false)
    }

    async fn submitted_after(
        &mut self,
        _sql: &'static str,
        _account: &str,
        _cursor: &str,
    ) -> Result<Vec<String>, ()> {
        Err(())
    }

    async fn load(&mut self, _sql: &'static str, _offer_id: &str) -> Result<Option<Value>, ()> {
        Err(())
    }

    async fn record(&mut self, _effect: Effect<'_>) -> Result<(), ()> {
        Err(())
    }
}

/// The stub never waits, so a single poll completes the projection.
fn ready<F: Future>(future: F) -> F::Output {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(output) => output,
        Poll::Pending => unreachable!("the census transaction never waits"),
    }
}

fn classify(kind: &str, data: Value) -> Result<&'static str, &'static str> {
    let event = Event {
        event_type: kind.to_owned(),
        // Bound by the runner after its own integer check; the census script
        // counts stream versions past that range with SQL.
        stream_version: 1,
        global_position: "1".to_owned(),
        timing: Timing {
            recorded_at: String::new(),
        },
        data,
    };
    match ready(project(&mut Unchanged, &event)) {
        Ok(()) => Ok("accepted"),
        Err(Failure::InvalidEvent) => Ok("stalls:accountId"),
        // The stub reports no change, so nothing past the decode can run.
        Err(_) => Err(REFUSED),
    }
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, &'static str), Class> = BTreeMap::new();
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
            Err(_) => "native-stalls:unreadable-payload",
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object",
            Ok(data) => classify(label, data)?,
        };
        let class = classes.entry((label, outcome)).or_default();
        class.events += 1;
        if outcome != "accepted" {
            class.streams.insert(header.stream_id);
        }
    }
    let rows: Vec<Value> = classes
        .into_iter()
        .map(|((event_type, outcome), class)| {
            let mut row = Map::new();
            row.insert("eventType".into(), event_type.into());
            row.insert("outcome".into(), outcome.into());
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

    const DISABLED: &str = "marketplace.seller-listing-availability.offers-disabled";
    const ENABLED: &str = "marketplace.seller-listing-availability.offers-enabled";
    const STREAM: &str = "marketplace.seller-listing-availability-zq-secret-a";

    fn line(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream})
        )
    }

    #[test]
    fn counts_accepted_and_stalled_classes_without_values() {
        let input = [
            line(DISABLED, STREAM, r#"{"accountId": "zq-secret-acct"}"#),
            line(
                ENABLED,
                STREAM,
                r#"{"accountId": "zq-secret-acct", "zq-secret": 1}"#,
            ),
            // The incumbent writes standing for `undefined` or the number's text.
            line(DISABLED, "marketplace.zq-secret-b", "{}"),
            line(ENABLED, "marketplace.zq-secret-b", r#"{"accountId": 7}"#),
            line(ENABLED, "marketplace.zq-secret-c", r#"{"accountId": null}"#),
            line(DISABLED, "marketplace.zq-secret-d", "[[[["),
            line(DISABLED, "marketplace.zq-secret-e", "\"zq-secret\""),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        let text = report.to_string();
        assert!(!text.contains("zq-secret"), "an identifier or value leaked");
        assert_eq!(
            report,
            json!({"events": 7, "classes": [
                {"eventType": DISABLED, "outcome": "accepted", "events": 1},
                {"eventType": DISABLED, "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": DISABLED, "outcome": "native-stalls:unreadable-payload", "events": 1, "streams": 1},
                {"eventType": DISABLED, "outcome": "stalls:accountId", "events": 1, "streams": 1},
                {"eventType": ENABLED, "outcome": "accepted", "events": 1},
                {"eventType": ENABLED, "outcome": "stalls:accountId", "events": 2, "streams": 2},
            ]})
        );
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let refused = Err(REFUSED);
        assert_eq!(
            census(line("marketplace.unrelated", STREAM, "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": DISABLED, "streamId": STREAM, "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(DISABLED, STREAM, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(DISABLED, STREAM, &big);
        assert_eq!(census(input.as_bytes()), Err(REFUSED));
    }
}
