//! Read-only decode census for the support affected-line-amount cutover.
//!
//! stdin carries one line per stored fact the group subscribes to: Ordering's
//! facts in global order, then Payments' in global order. Each line is a JSON
//! header `{"type","streamId","firstInvalidAmount"}`, a tab, then the stored
//! jsonb text. `firstInvalidAmount` is the census script's SQL verdict: the
//! 1-based position of the first line item whose string, number or boolean
//! amount does not parse as numeric(12, 2), or null. Each fact is planned by
//! the runner's own `plan`. stdout carries one JSON document of counts keyed
//! by event type and outcome class. Payload values and stream, order, line
//! and payment identifiers never reach the output.
//!
//! Classes:
//! - `accepted`: the native runner writes what the incumbent writes.
//! - `stalls:<field>`: a value node-postgres binds as JSON text or an array
//!   literal, or line items or order ids stored as a string (the incumbent
//!   iterates its characters). The native member stalls at it until an
//!   operator hands the group back; the incumbent applies it.
//! - `poisons:<field>`: a read that throws in the incumbent (a property of
//!   null, a value that is not iterable, a currency that is not a string).
//!   Both sides quarantine the stream.
//! - `refused:write`: a line item or order id written before any stop whose
//!   write the target refuses on both sides: a null order, line or amount
//!   (`NOT NULL`), or an amount that does not parse as numeric(12, 2). Both
//!   quarantine the stream. A repeated line in one fact can be over-reported:
//!   the census does not model which of the two statements writes it.
//! - `deferred`: a later fact in a stream that member quarantined.
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler.
//!
//! A quarantined Ordering order also halts a later Payments fact for that
//! order on both sides; the census does not follow that across members.
use chase_sets_support_affected_line_amount_runner::plan::{self, Stop, Text};
use chase_sets_support_affected_line_amount_runner::{ORDERING_EVENT_TYPES, PAYMENTS_EVENT_TYPES};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// One stored fact never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;
const REFUSED: &str = "census input refused";

struct Header {
    event_type: String,
    stream_id: String,
    first_invalid_amount: Option<usize>,
}

/// Exactly `{"type": string, "streamId": string, "firstInvalidAmount": positive integer or null}`.
fn parse_header(text: &str) -> Option<Header> {
    let Value::Object(map) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    if map.len() != 3 {
        return None;
    }
    let first_invalid_amount = match map.get("firstInvalidAmount")? {
        Value::Null => None,
        Value::Number(n) => Some(usize::try_from(n.as_u64().filter(|n| *n > 0)?).ok()?),
        _ => return None,
    };
    Some(Header {
        event_type: map.get("type")?.as_str()?.to_owned(),
        stream_id: map.get("streamId")?.as_str()?.to_owned(),
        first_invalid_amount,
    })
}

#[derive(Default)]
struct Class {
    events: u64,
    streams: HashSet<String>,
}

fn stop(stop: Stop) -> String {
    match stop {
        Stop::Stall(field) => format!("stalls:{field}"),
        Stop::Poison(field) => format!("poisons:{field}"),
    }
}

/// The 0-based position of the first written bind that is NULL.
fn first_null<'a>(binds: impl IntoIterator<Item = &'a Text>) -> Option<usize> {
    binds.into_iter().position(Option::is_none)
}

fn classify(kind: &str, payload: &Value, first_invalid_amount: Option<usize>) -> String {
    if ORDERING_EVENT_TYPES.contains(&kind) {
        let planned = match plan::lines(payload) {
            Ok(planned) => planned,
            Err(s) => return stop(s),
        };
        let written = planned.items.len();
        let nulls = planned.items.iter().position(|item| {
            planned.order.is_none() || item.line.is_none() || item.amount.is_none()
        });
        let invalid = first_invalid_amount.map(|n| n - 1);
        let refused = [nulls, invalid].into_iter().flatten().min();
        if refused.is_some_and(|k| k < written) {
            return "refused:write".into();
        }
        return planned.stop.map_or_else(|| "accepted".into(), stop);
    }
    let planned = match plan::currencies(payload) {
        Ok(planned) => planned,
        Err(s) => return stop(s),
    };
    if first_null(&planned.orders).is_some() {
        return "refused:write".into();
    }
    planned.stop.map_or_else(|| "accepted".into(), stop)
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    // Each member quarantines a stream on a poison or refused write and
    // defers its later facts; the members' streams never share a name.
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
        let label = ORDERING_EVENT_TYPES
            .iter()
            .chain(PAYMENTS_EVENT_TYPES.iter())
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or(REFUSED)?;
        // The SQL verdict reads line items, which only Ordering facts carry.
        if header.first_invalid_amount.is_some() && !ORDERING_EVENT_TYPES.contains(&label) {
            return Err(REFUSED);
        }
        events += 1;
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            // Both page reads refuse it before any handler, in any stream.
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object".to_owned(),
            Ok(_) if quarantined.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => classify(label, &data, header.first_invalid_amount),
        };
        if outcome == "refused:write" || outcome.starts_with("poisons:") {
            quarantined.insert(header.stream_id.clone());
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

    const LINES: &str = "ordering.order.line-item-amounts-published";
    const PAYMENT: &str = "payments.payment-created";
    const ORDER: &str = "ordering.order-zq-secret-a";

    fn line(event_type: &str, stream: &str, invalid: Option<u64>, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "firstInvalidAmount": invalid})
        )
    }

    #[test]
    fn counts_accepted_stalled_poisoned_refused_and_deferred_classes_without_values() {
        let input = [
            line(
                LINES,
                ORDER,
                None,
                r#"{"orderId": "zq-secret-o", "lineItems": [{"lineId": "zq-l1", "amount": "1.50"}, {"lineId": 7, "amount": 2}]}"#,
            ),
            // An object amount binds as JSON text: native stalls.
            line(
                LINES,
                "ordering.order-zq-secret-b",
                None,
                r#"{"orderId": "zq-b", "lineItems": [{"lineId": "zq-l", "amount": {"v": 1}}]}"#,
            ),
            // Line items stored as a string: the incumbent iterates characters.
            line(LINES, "ordering.order-zq-secret-c", None, r#"{"orderId": "zq-c", "lineItems": "zq"}"#),
            // Missing line items are not iterable: both poison the stream.
            line(LINES, "ordering.order-zq-secret-d", None, r#"{"orderId": "zq-d"}"#),
            line(LINES, "ordering.order-zq-secret-d", None, r#"{"orderId": "zq-d", "lineItems": []}"#),
            // A refused amount on the first item precedes the second item's stall.
            line(
                LINES,
                "ordering.order-zq-secret-e",
                Some(1),
                r#"{"orderId": "zq-e", "lineItems": [{"lineId": "zq-l", "amount": "abc"}, {"lineId": [1], "amount": "1"}]}"#,
            ),
            // A stall on the first item comes before the second's refusal.
            line(
                LINES,
                "ordering.order-zq-secret-f",
                Some(2),
                r#"{"orderId": "zq-f", "lineItems": [{"lineId": [1], "amount": "1"}, {"lineId": "zq-l", "amount": "abc"}]}"#,
            ),
            // A missing line id is NULL in a NOT NULL column.
            line(LINES, "ordering.order-zq-secret-g", None, r#"{"orderId": "zq-g", "lineItems": [{"amount": "1"}]}"#),
            // A null order with no items writes nothing but the delete.
            line(LINES, "ordering.order-zq-secret-h", None, r#"{"lineItems": []}"#),
            line(
                PAYMENT,
                "payments.payment-zq-secret-p",
                None,
                r#"{"currencyCode": " USD ", "orderIds": ["zq-o1", 7]}"#,
            ),
            line(PAYMENT, "payments.payment-zq-secret-q", None, r#"{"currencyCode": 840, "orderIds": []}"#),
            line(PAYMENT, "payments.payment-zq-secret-r", None, r#"{"currencyCode": "usd", "orderIds": [null]}"#),
            line(PAYMENT, "payments.payment-zq-secret-s", None, r#"{"currencyCode": "usd", "orderIds": [{"id": 1}]}"#),
            line(PAYMENT, "payments.payment-zq-secret-t", None, "[[[["),
            line(PAYMENT, "payments.payment-zq-secret-u", None, "\"zq-secret\""),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        assert!(
            !report.to_string().contains("zq"),
            "an identifier or value leaked"
        );
        assert_eq!(
            report,
            json!({"events": 15, "classes": [
                {"eventType": LINES, "outcome": "accepted", "events": 2},
                {"eventType": LINES, "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": LINES, "outcome": "poisons:lineItems", "events": 1, "streams": 1},
                {"eventType": LINES, "outcome": "refused:write", "events": 2, "streams": 2},
                {"eventType": LINES, "outcome": "stalls:amount", "events": 1, "streams": 1},
                {"eventType": LINES, "outcome": "stalls:lineId", "events": 1, "streams": 1},
                {"eventType": LINES, "outcome": "stalls:lineItems", "events": 1, "streams": 1},
                {"eventType": PAYMENT, "outcome": "accepted", "events": 1},
                {"eventType": PAYMENT, "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": PAYMENT, "outcome": "native-stalls:unreadable-payload", "events": 1, "streams": 1},
                {"eventType": PAYMENT, "outcome": "poisons:currencyCode", "events": 1, "streams": 1},
                {"eventType": PAYMENT, "outcome": "refused:write", "events": 1, "streams": 1},
                {"eventType": PAYMENT, "outcome": "stalls:orderIds", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn refuses_foreign_types_malformed_headers_and_unterminated_input() {
        let refused = Err(REFUSED);
        assert_eq!(
            census(line("ordering.unrelated", ORDER, None, "{}").as_bytes()),
            refused
        );
        // The amount verdict belongs to Ordering facts only.
        assert_eq!(
            census(line(PAYMENT, ORDER, Some(1), "{}").as_bytes()),
            refused
        );
        for header in [
            json!({"type": LINES, "streamId": ORDER}),
            json!({"type": LINES, "streamId": ORDER, "firstInvalidAmount": 0}),
            json!({"type": LINES, "streamId": ORDER, "firstInvalidAmount": "1"}),
            json!({"type": LINES, "streamId": ORDER, "firstInvalidAmount": null, "x": 1}),
        ] {
            assert_eq!(census(format!("{header}\t{{}}\n").as_bytes()), refused);
        }
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(LINES, ORDER, None, "{}");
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
            census(line(LINES, ORDER, None, &big).as_bytes()),
            Err(REFUSED)
        );
    }
}
