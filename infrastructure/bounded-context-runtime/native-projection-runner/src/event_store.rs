//! What every native writer of an event store shares, so that a stream can be written from any of
//! them and from `event-store.ts`: the lock every append shares, the row that is a stream's head,
//! how a stream is filed, and the notice of a commit.
use crate::js;
use serde_json::{Value, json};

/// `EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY`. Appenders share it; a
/// catch-up read takes it exclusively before it captures the horizon.
pub const APPEND_LOCK: i64 = -8_041_932_795_057_830_931;
/// `EVENT_STORE_MAX_PAYLOAD_BYTES`.
pub const PAYLOAD_LIMIT: usize = 64 * 1024;
/// `EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES`.
pub const LARGE_PAYLOAD_LIMIT: usize = 1024 * 1024;
/// `LARGE_EVENT_TYPES`.
const LARGE_EVENTS: &[&str] = &[
    "catalog.catalog-item.product-measures-resolved",
    "checkout.session.started",
    "checkout.session.fulfillment-preview-recorded",
    "checkout.session.reservations-recorded",
    "checkout.session.orders-created",
    "ordering.order.created",
    "ordering.order.cancelled",
    "fulfillment.shipment.created",
    "payments.payment.creation-recorded.v1",
    "payments.payment-created",
    "payments.payment-captured",
    "payments.payment-failed",
    "payments.payment-refunded",
    "payments.payment-disputed",
    "payments.payment-fraud-warning-received",
    "payments.payment-fraud-review-opened",
    "payments.payment-fraud-review-closed",
];
/// How many levels of objects and lists a payload or metadata may have, itself included. serde_json,
/// with which every native reader takes an event, refuses one more.
pub const LEVELS: usize = 127;
/// `EVENT_STORE_WAKE_NOTIFICATION_MAX_PAYLOAD_BYTES`.
pub const WAKE_LIMIT: usize = 4 * 1024;

pub const ENSURE_HEAD: &str = "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ($1, 0, $2::text::timestamptz) ON CONFLICT (stream_id) DO NOTHING";
pub const LOCK_HEAD: &str =
    "SELECT current_version FROM event_store_streams WHERE stream_id = $1 FOR UPDATE";
/// Takes `APPEND_LOCK`.
pub const SHARE_APPEND: &str = "SELECT pg_advisory_xact_lock_shared($1::bigint)";
pub const MOVE_HEAD: &str = "UPDATE event_store_streams SET current_version = $2, updated_at = $3::text::timestamptz WHERE stream_id = $1";
/// Sends a `wake`.
pub const NOTIFY: &str = "SELECT pg_notify('platform_event_store_commits', $1)";

/// `eventStoreMaxPayloadBytes`.
pub fn payload_limit(kind: &str) -> usize {
    if LARGE_EVENTS.contains(&kind) {
        LARGE_PAYLOAD_LIMIT
    } else {
        PAYLOAD_LIMIT
    }
}

/// Whether an event can have this as its payload or metadata, so that every reader gets back what was
/// stored: an object of at most [`LEVELS`] levels, without a number beyond a double. Only a build with
/// serde_json's `arbitrary_precision` can hold such a number, and `js::stringify` writes it as null.
pub fn is_storable(value: &Value) -> bool {
    value.is_object() && is_readable(value, LEVELS)
}

fn is_readable(value: &Value, levels: usize) -> bool {
    match value {
        Value::Number(number) => number.as_f64().is_some_and(f64::is_finite),
        Value::Array(items) => levels > 0 && items.iter().all(|item| is_readable(item, levels - 1)),
        Value::Object(fields) => {
            levels > 0 && fields.values().all(|item| is_readable(item, levels - 1))
        }
        Value::Null | Value::Bool(_) | Value::String(_) => true,
    }
}

/// `streamContextName`: the text before the first dot, unless that is empty.
pub fn context_name(stream: &str) -> &str {
    match stream.split_once('.') {
        Some((name, _)) if !name.is_empty() => name,
        _ => stream,
    }
}

/// `streamCategory`: the text before the last dash, unless that is empty.
pub fn category(stream: &str) -> &str {
    match stream.rsplit_once('-') {
        Some((name, _)) if !name.is_empty() => name,
        _ => stream,
    }
}

/// The commit notification the relay reads about what one stream was given, or
/// None where the incumbent drops one that is too long. It carries positions
/// and types, never a payload.
///
/// `source` is the context that owns the stream. Its name need not start the
/// stream's: Platform Operations owns the `support.` streams, and its commands
/// name it to the incumbent's store for the same reason.
pub fn wake(
    source: &str,
    stream: &str,
    correlation: &str,
    emitted_at: &str,
    stored: &[(&str, i64)],
) -> Option<String> {
    let mut kinds: Vec<&str> = Vec::new();
    for (kind, _) in stored {
        if !kinds.contains(kind) {
            kinds.push(kind);
        }
    }
    let text = js::stringify(&json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "event-store.commit",
        "source": "event-core-postgres",
        "emittedAt": emitted_at,
        "correlationId": correlation,
        "payload": {
            "sourceContextName": source,
            "streamCategory": category(stream),
            "firstGlobalPosition": stored.first()?.1.to_string(),
            "lastGlobalPosition": stored.last()?.1.to_string(),
            "eventCount": stored.len(),
            "eventTypes": kinds,
        },
    }));
    (text.len() <= WAKE_LIMIT).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_a_stream_as_the_event_store_does() {
        for (stream, context, group) in [
            ("ordering.order-ord_1", "ordering", "ordering.order"),
            ("ordering.order-ord-1", "ordering", "ordering.order-ord"),
            ("a.b.c", "a", "a.b.c"),
            (".order", ".order", ".order"),
            ("-1", "-1", "-1"),
            ("plain", "plain", "plain"),
        ] {
            assert_eq!((context_name(stream), category(stream)), (context, group));
        }
    }

    #[test]
    fn a_wake_is_measured_in_bytes_and_one_byte_too_many_drops_it() {
        let wake = |correlation: &str| wake("a", "a.b-1", correlation, "now", &[("a.c", 7)]);
        let room = WAKE_LIMIT - wake("").unwrap().len();
        assert_eq!(wake(&"t".repeat(room)).unwrap().len(), WAKE_LIMIT);
        assert_eq!(wake(&"t".repeat(room + 1)), None);
        assert_eq!(wake(&"\u{e9}".repeat(room / 2 + 1)), None);
    }

    /// `event-store.ts` has the only list. When this fails, take its list and its limits.
    #[test]
    fn the_events_that_may_be_large_are_the_ones_the_event_store_lists() {
        let store = include_str!("../../../event-core-postgres/event-store.ts").replace('\r', "");
        for text in [
            "export const EVENT_STORE_MAX_PAYLOAD_BYTES = 64 * 1024;",
            "export const EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES = 1024 * 1024;",
            "return LARGE_EVENT_TYPES.has(eventType) ? EVENT_STORE_LARGE_EVENT_MAX_PAYLOAD_BYTES : EVENT_STORE_MAX_PAYLOAD_BYTES;",
        ] {
            assert!(store.contains(text), "{text}");
        }
        let (_, list) = store.split_once("const LARGE_EVENT_TYPES").unwrap();
        let (list, _) = list.split_once("]);").unwrap();
        let listed: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(listed, LARGE_EVENTS);
        assert_eq!(payload_limit("ordering.order.created"), LARGE_PAYLOAD_LIMIT);
        assert_eq!(
            payload_limit("ordering.order.reservation-confirmed"),
            PAYLOAD_LIMIT
        );
    }

    #[test]
    fn only_an_object_that_can_be_read_back_is_storable() {
        for value in [json!(null), json!([]), json!("a"), json!(1), json!(true)] {
            assert!(!is_storable(&value), "{value}");
        }
        for value in [
            json!({}),
            json!({ "a": [f64::MAX, f64::MIN, u64::MAX, null] }),
        ] {
            assert!(is_storable(&value), "{value}");
        }
        // An object around lists, one level each.
        let nested = |levels: usize| {
            let lists = (1..levels).fold(json!(1), |inner, _| json!([inner]));
            json!({ "a": lists })
        };
        for levels in [1, 2, LEVELS - 1, LEVELS, LEVELS + 1, LEVELS + 2] {
            let value = nested(levels);
            let is_read = serde_json::from_str::<Value>(&js::stringify(&value)).is_ok();
            assert_eq!(is_read, levels <= LEVELS, "{levels}");
            assert_eq!(is_storable(&value), is_read, "{levels}");
        }
        assert!(serde_json::from_str::<Value>(r#"{"a":1e400}"#).is_err());
    }

    #[test]
    fn there_is_no_wake_for_nothing() {
        assert_eq!(wake("a", "a.b-1", "trace", "now", &[]), None);
    }
}
