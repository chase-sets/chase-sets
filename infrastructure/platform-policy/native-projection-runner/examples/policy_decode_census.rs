//! Read-only decode census for the platform-policy document group cutover.
//!
//! stdin carries one line per stored policy fact of one context, in global
//! order, only from streams under the document prefix: both runners page
//! no other stream, so a line outside it is refused as input. Each line is a JSON header `{"type","streamId","invalidTime"}`, a
//! tab, then the stored jsonb text. `invalidTime` is the census script's SQL
//! verdict: whether a string `effectiveFrom` or `effectiveUntil` does not
//! parse as `timestamptz`. Each fact is planned by the runner's own `plan`.
//! stdout carries one JSON document of counts keyed by event type and
//! outcome class. Payload values and stream, document and actor identifiers
//! never reach the output.
//!
//! Classes:
//! - `accepted`: the native runner writes what the incumbent writes.
//! - `stalls:<field>`: a field the incumbent may coerce (a number or boolean
//!   it binds as text, an object or array), `stalls:missingActor` for an
//!   absent actor the incumbent takes from the event's audit actor. The
//!   native group stalls at it until an operator hands the group back.
//! - `refused:write`: a planned write the target refuses on both runners: a
//!   NULL in a `NOT NULL` column of the history row (or of a created
//!   document), or an effective time that is not a `timestamptz`. Both
//!   quarantine the stream.
//! - `deferred`: a later fact in a stream that is quarantined.
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler.
use chase_sets_platform_policy_projection_runner::{
    Bind, CREATED, EVENT_TYPES, Refusal, STREAM_PREFIX, Statement, plan,
};
use chase_sets_projection_runner::Fact;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// One stored fact never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;
const REFUSED: &str = "census input refused";

struct Header {
    event_type: &'static str,
    stream_id: String,
    invalid_time: bool,
}

/// Exactly `{"type": subscribed type, "streamId": document stream, "invalidTime": bool}`.
fn parse_header(text: &str) -> Option<Header> {
    let Value::Object(map) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    if map.len() != 3 {
        return None;
    }
    let kind = map.get("type")?.as_str()?;
    Some(Header {
        event_type: EVENT_TYPES.iter().find(|t| **t == kind).copied()?,
        stream_id: map
            .get("streamId")?
            .as_str()
            .filter(|s| s.starts_with(STREAM_PREFIX))?
            .to_owned(),
        invalid_time: map.get("invalidTime")?.as_bool()?,
    })
}

fn stall(refusal: Refusal) -> Result<String, &'static str> {
    Ok(match refusal {
        // The header admits only document streams, which no runner refuses.
        Refusal::WrongStream => return Err(REFUSED),
        // The census classifies a non-object payload before planning.
        Refusal::Payload => "incumbent-stalls:payload-not-object".into(),
        Refusal::Field(field) => format!("stalls:{field}"),
        Refusal::Actor => "stalls:missingActor".into(),
    })
}

/// The bind positions of `NOT NULL` columns: every created document column
/// but `effective_until`, and the history row's document, policy key, actor,
/// status, value and effective-from columns. A revision's update sets only
/// columns the history row also requires.
fn refuses_null(kind: &str, statements: &[Statement<'_>]) -> bool {
    let null = |statement: &Statement<'_>, positions: &[usize]| {
        positions
            .iter()
            .any(|p| statement.values.get(*p).is_none_or(|v| *v == Bind::Null))
    };
    let history = statements
        .last()
        .is_none_or(|h| null(h, &[0, 1, 4, 5, 6, 7]));
    let document = kind == CREATED
        && statements
            .first()
            .is_none_or(|d| null(d, &[0, 1, 2, 3, 4, 5, 6]));
    history || document
}

fn classify(header: &Header, payload: Value) -> Result<String, &'static str> {
    let fact = Fact {
        id: String::new(),
        stream: header.stream_id.clone(),
        version: 1,
        position: 0,
        kind: header.event_type.to_owned(),
        payload,
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    Ok(match plan(&fact) {
        Err(refusal) => stall(refusal)?,
        // Only subscribed types are read; each plans its two statements.
        Ok(None) => return Err(REFUSED),
        Ok(Some(statements)) => {
            if header.invalid_time || refuses_null(header.event_type, &statements) {
                "refused:write".into()
            } else {
                "accepted".into()
            }
        }
    })
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    let mut quarantined: HashSet<String> = HashSet::new();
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
        events += 1;
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            // Both page reads refuse it before any handler, in any stream.
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object".to_owned(),
            Ok(_) if quarantined.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => classify(&header, data)?,
        };
        if outcome == "refused:write" {
            quarantined.insert(header.stream_id.clone());
        }
        let counted = outcome != "accepted";
        let class = classes.entry((header.event_type, outcome)).or_default();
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

    const REVISED: &str = "platform-policy.document.revised";
    const DOC: &str = "platform-policy.document-zq-secret-a";

    fn line(event_type: &str, stream: &str, invalid: bool, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "invalidTime": invalid})
        )
    }

    const FULL: &str = r#"{"documentId": "zq-d", "policyKey": "zq-k", "contextName": "zq-c", "schemaSummary": "zq-s", "status": "active", "value": {"zq": 1}, "effectiveFrom": "2026-01-01T00:00:00Z", "actorUserId": "zq-u"}"#;

    #[test]
    fn counts_accepted_stalled_refused_and_deferred_classes_without_values() {
        let input = [
            line(CREATED, DOC, false, FULL),
            line(REVISED, DOC, false, FULL),
            // A numeric status: the incumbent binds its text, the port stalls.
            line(
                REVISED,
                "platform-policy.document-zq-secret-b",
                false,
                r#"{"documentId": "zq-d", "policyKey": "zq-k", "status": 7, "value": 1, "effectiveFrom": "zq", "actorUserId": "zq-u"}"#,
            ),
            // No actor: the incumbent takes the audit actor.
            line(
                REVISED,
                "platform-policy.document-zq-secret-c",
                false,
                r#"{"documentId": "zq-d", "policyKey": "zq-k", "status": "a", "value": 1, "effectiveFrom": "zq"}"#,
            ),
            // An absent value is NULL in a NOT NULL column; the stream defers.
            line(
                REVISED,
                "platform-policy.document-zq-secret-d",
                false,
                r#"{"documentId": "zq-d", "policyKey": "zq-k", "status": "a", "effectiveFrom": "zq", "actorUserId": "zq-u"}"#,
            ),
            line(REVISED, "platform-policy.document-zq-secret-d", false, FULL),
            // The SQL time verdict refuses the write.
            line(CREATED, "platform-policy.document-zq-secret-e", true, FULL),
            // A created document needs its schema summary.
            line(
                CREATED,
                "platform-policy.document-zq-secret-f",
                false,
                r#"{"documentId": "zq-d", "policyKey": "zq-k", "contextName": "zq-c", "status": "a", "value": null, "effectiveFrom": "zq", "actorUserId": "zq-u"}"#,
            ),
            line(CREATED, "platform-policy.document-zq-secret-g", false, "[[[["),
            line(CREATED, "platform-policy.document-zq-secret-h", false, "\"zq-secret\""),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        assert!(
            !report.to_string().contains("zq"),
            "an identifier or value leaked"
        );
        assert_eq!(
            report,
            json!({"events": 10, "classes": [
                {"eventType": CREATED, "outcome": "accepted", "events": 1},
                {"eventType": CREATED, "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": CREATED, "outcome": "native-stalls:unreadable-payload", "events": 1, "streams": 1},
                {"eventType": CREATED, "outcome": "refused:write", "events": 2, "streams": 2},
                {"eventType": REVISED, "outcome": "accepted", "events": 1},
                {"eventType": REVISED, "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": REVISED, "outcome": "refused:write", "events": 1, "streams": 1},
                {"eventType": REVISED, "outcome": "stalls:missingActor", "events": 1, "streams": 1},
                {"eventType": REVISED, "outcome": "stalls:status", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn a_json_null_value_is_written_as_the_jsonb_null() {
        let data = FULL.replace(r#"{"zq": 1}"#, "null");
        let report = census(line(REVISED, DOC, false, &data).as_bytes()).unwrap();
        assert_eq!(
            report,
            json!({"events": 1, "classes": [{"eventType": REVISED, "outcome": "accepted", "events": 1}]})
        );
    }

    #[test]
    fn refuses_foreign_types_malformed_headers_and_unterminated_input() {
        let refused = Err(REFUSED);
        assert_eq!(
            census(line("platform-policy.unrelated", DOC, false, "{}").as_bytes()),
            refused
        );
        for header in [
            json!({"type": CREATED, "streamId": DOC}),
            json!({"type": CREATED, "streamId": DOC, "invalidTime": "false"}),
            json!({"type": CREATED, "streamId": DOC, "invalidTime": false, "x": 1}),
            json!({"type": CREATED, "streamId": 1, "invalidTime": false}),
            // Neither runner pages a stream outside the document prefix.
            json!({"type": CREATED, "streamId": "identity.account-a", "invalidTime": false}),
        ] {
            assert_eq!(census(format!("{header}\t{{}}\n").as_bytes()), refused);
        }
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(CREATED, DOC, false, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        assert_eq!(
            census(line(CREATED, DOC, false, &big).as_bytes()),
            Err(REFUSED)
        );
    }
}
