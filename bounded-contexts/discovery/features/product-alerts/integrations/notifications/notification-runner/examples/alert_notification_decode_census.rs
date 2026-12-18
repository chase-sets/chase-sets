//! Read-only decode census for the Discovery product-alert notification cutover.
//!
//! stdin carries one line per stored Marketplace fact the projection
//! subscribes to, in global order: a JSON header
//! `{"type","streamId","writeRefused"}`, a tab, then the stored jsonb text.
//! `writeRefused` is the census script's SQL verdict, from the activity
//! table's own constraints, on whether this fact's write would fail. Each fact
//! is planned by the runner's own `plan`.
//! stdout carries one JSON document of counts keyed by event type and outcome
//! class. Payload values and stream, event, listing, offer and account
//! identifiers never reach the output; a refusal is named only by the
//! planner's own field.
//!
//! Classes:
//! - `accepted`: the native plan binds the incumbent's statements.
//! - `stalls:<field>`: a field the incumbent converts with `String()` or
//!   `Number()` from a type this port does not render (an Away account id, a
//!   quantity that is not a JSON integer within int4, a non-string text
//!   field); the native runner stops the whole group at it until an operator
//!   hands it back. An update's fields are decoded only when its activity row
//!   exists, which an earlier created or submitted fact in this census makes.
//! - `untracked:<field>`: the same refusal on an update whose activity row no
//!   earlier fact created; both runners return before reading its fields.
//! - `stalls-if-alerted:currency`: a three-letter currency other than USD on a
//!   priced fact. The notification path renders it only when an alert
//!   matches, and the native runner stalls there; the incumbent renders it.
//! - `refused-if-alerted:link`: a created or submitted catalog item id the
//!   link builder refuses; when an alert matches, both runners quarantine the
//!   stream.
//! - `refused:write`: a created or submitted fact, or an update to an activity
//!   row that exists, whose write the activity table refuses. Both runners send
//!   the same statement and binds, so the write fails on both, rolls back and
//!   quarantines the stream; a refused create makes no activity row. A price
//!   update binds an unconstrained numeric and coerces it to numeric(12, 2)
//!   only when its version guard matches; the census assumes it does, which
//!   holds for an update in the activity's own stream. An overflowing amount
//!   on a cross-stream update to a newer row is over-reported as refused, never
//!   hidden as a native divergence.
//! - `deferred`: a later fact in a stream quarantined by a refused write; both
//!   runners defer it.
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler.
use chase_sets_discovery_product_alert_notification_runner::{
    Change, EVENT_TYPES, Plan, Refusal, plan,
};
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
    write_refused: bool,
}

/// Exactly `{"type": string, "streamId": string, "writeRefused": bool}`.
fn parse_header(text: &str) -> Option<Header> {
    let Value::Object(map) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    if map.len() != 3 {
        return None;
    }
    Some(Header {
        event_type: map.get("type")?.as_str()?.to_owned(),
        stream_id: map.get("streamId")?.as_str()?.to_owned(),
        write_refused: map.get("writeRefused")?.as_bool()?,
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

/// The link builder's `safeValue` for a path parameter (plan.rs `safe_value`).
fn linkable(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= 256
        && !value
            .chars()
            .any(|c| c <= '\u{20}' || c == '\u{7f}' || "\\/%?#".contains(c))
        && value != "."
        && value != ".."
}

/// A currency the notification path would reach (`should_notify` admits only
/// three ASCII capitals) and `format_money` does not render.
fn unrendered(code: Option<&str>) -> bool {
    code.is_some_and(|c| c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase()) && c != "USD")
}

/// Created and submitted activity ids seen so far, by side. They stay in
/// memory and never reach the output.
#[derive(Default)]
struct Tracked {
    listings: HashSet<String>,
    offers: HashSet<String>,
}

fn classify(
    kind: &str,
    stream: &str,
    data: Value,
    write_refused: bool,
    tracked: &mut Tracked,
) -> Result<String, &'static str> {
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
    let planned = match plan(&fact) {
        Ok(Some(planned)) => planned,
        // Every subscribed type plans; anything else is a caller defect.
        Ok(None) => return Err(REFUSED),
        Err(Refusal::Field(field)) => return Ok(format!("stalls:{}", reason(field))),
        Err(_) => return Err(REFUSED),
    };
    let (activity, creates, change) = match planned {
        Plan::Suppress { .. } | Plan::Lifecycle { .. } => return Ok("accepted".into()),
        Plan::Market {
            activity,
            creates,
            change,
        } => (activity, creates, change),
    };
    let offer = kind.starts_with("marketplace.offer.");
    let ids = if offer {
        &mut tracked.offers
    } else {
        &mut tracked.listings
    };
    let known = ids.contains(&activity);
    let change = match change {
        Ok(change) => change,
        Err(Refusal::Field(field)) if creates || known => {
            // The incumbent converts the field and writes the row; the native
            // runner stalls before either.
            if creates {
                ids.insert(activity);
            }
            return Ok(format!("stalls:{}", reason(field)));
        }
        Err(Refusal::Field(field)) => return Ok(format!("untracked:{}", reason(field))),
        Err(_) => return Err(REFUSED),
    };
    // Both runners return before writing an update whose row does not exist.
    if (creates || known) && write_refused {
        return Ok("refused:write".into());
    }
    if creates {
        ids.insert(activity);
    }
    Ok(match change {
        Change::ListingCreated(insert) | Change::OfferSubmitted(insert) => {
            if !linkable(&insert.catalog) {
                "refused-if-alerted:link".into()
            } else if unrendered(insert.currency) {
                "stalls-if-alerted:currency".into()
            } else {
                "accepted".into()
            }
        }
        Change::ListingPrice { currency, .. } if (creates || known) && unrendered(currency) => {
            "stalls-if-alerted:currency".into()
        }
        Change::OfferPrice { currency, .. }
            if (creates || known) && unrendered(Some(&currency)) =>
        {
            "stalls-if-alerted:currency".into()
        }
        _ => "accepted".into(),
    })
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    let mut tracked = Tracked::default();
    // Both runners quarantine a stream on a refused write and defer its later
    // facts, so those are not planned here either.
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
        // Only the projection's own event types are labelled; anything else is
        // a caller defect, not a census class.
        let label = EVENT_TYPES
            .iter()
            .find(|t| **t == header.event_type)
            .copied()
            .ok_or(REFUSED)?;
        events += 1;
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            // Both page reads refuse it before any handler, in any stream.
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object".to_owned(),
            Ok(_) if quarantined.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => classify(
                label,
                &header.stream_id,
                data,
                header.write_refused,
                &mut tracked,
            )?,
        };
        if outcome == "refused:write" {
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

    const CREATED: &str = "marketplace.listing.created";
    const QUANTITY: &str = "marketplace.listing.quantity-cap-updated";
    const LISTING_PRICE: &str = "marketplace.listing.price-updated";
    const SUBMITTED: &str = "marketplace.offer.submitted";
    const OFFER_PRICE: &str = "marketplace.offer.price-updated";
    const DISABLED: &str = "marketplace.seller-listing-availability.offers-disabled";
    const PAUSED: &str = "marketplace.offer.paused";
    const LISTING: &str = "marketplace.listing-zq-secret-a";

    fn line(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "writeRefused": false})
        )
    }

    fn refused(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "writeRefused": true})
        )
    }

    #[test]
    fn counts_accepted_stalled_untracked_and_alert_dependent_classes_without_values() {
        let created = r#"{"accountId": "zq-secret-s", "catalogItemId": "zq-secret-c", "productId": "zq-secret-p", "priceAmount": "1.00", "priceCurrencyCode": "USD", "quantityCap": 2}"#;
        let input = [
            line(CREATED, LISTING, created),
            // The tracked listing's update decodes its fields: a numeric string stalls.
            line(QUANTITY, LISTING, r#"{"quantityCap": "3"}"#),
            // An untracked listing returns before its fields are read.
            line(QUANTITY, "marketplace.listing-zq-secret-b", r#"{"quantityCap": 2.5}"#),
            line(LISTING_PRICE, LISTING, r#"{"priceAmount": "2.00", "priceCurrencyCode": "EUR"}"#),
            line(
                CREATED,
                "marketplace.listing-zq-secret-d",
                r#"{"catalogItemId": "zq/secret", "priceCurrencyCode": "USD"}"#,
            ),
            line(
                SUBMITTED,
                "marketplace.offer-zq-secret-e",
                r#"{"offerId": "zq-secret-e", "catalogItemId": "zq-secret-c", "priceCurrencyCode": "CAD", "quantityRequested": 1}"#,
            ),
            line(
                OFFER_PRICE,
                "marketplace.offer-zq-secret-e",
                r#"{"offerId": "zq-secret-e", "priceAmount": "1", "priceCurrencyCode": "usd"}"#,
            ),
            line(DISABLED, "marketplace.zq-secret-f", r#"{"accountId": 7}"#),
            line(PAUSED, "marketplace.offer-zq-secret-e", r#"{"offerId": "zq-secret-e"}"#),
            line(CREATED, "marketplace.listing-zq-secret-g", "[[[["),
            line(CREATED, "marketplace.listing-zq-secret-h", "\"zq-secret\""),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        let text = report.to_string();
        assert!(!text.contains("zq"), "an identifier or value leaked");
        assert_eq!(
            report,
            json!({"events": 11, "classes": [
                {"eventType": CREATED, "outcome": "accepted", "events": 1},
                {"eventType": CREATED, "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": CREATED, "outcome": "native-stalls:unreadable-payload", "events": 1, "streams": 1},
                {"eventType": CREATED, "outcome": "refused-if-alerted:link", "events": 1, "streams": 1},
                {"eventType": LISTING_PRICE, "outcome": "stalls-if-alerted:currency", "events": 1, "streams": 1},
                {"eventType": QUANTITY, "outcome": "stalls:quantityCap", "events": 1, "streams": 1},
                {"eventType": QUANTITY, "outcome": "untracked:quantityCap", "events": 1, "streams": 1},
                {"eventType": PAUSED, "outcome": "accepted", "events": 1},
                {"eventType": OFFER_PRICE, "outcome": "accepted", "events": 1},
                {"eventType": SUBMITTED, "outcome": "stalls-if-alerted:currency", "events": 1, "streams": 1},
                {"eventType": DISABLED, "outcome": "stalls:accountId", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn a_refused_create_quarantines_its_stream_and_tracks_no_activity() {
        let input = [
            // The activity table refuses the price, so neither runner makes the row.
            refused(
                CREATED,
                LISTING,
                r#"{"priceAmount": "abc", "catalogItemId": "zq-secret-c"}"#,
            ),
            // Both runners defer the stream's later facts, even a malformed one.
            line(QUANTITY, LISTING, r#"{"quantityCap": "bad"}"#),
            // The same activity id from another stream has no row: untracked.
            line(
                QUANTITY,
                "marketplace.listing-zq-secret-b",
                r#"{"listingId": "zq-secret-a", "quantityCap": "bad"}"#,
            ),
            // A refused update to an activity no fact created writes nothing.
            refused(
                QUANTITY,
                "marketplace.listing-zq-secret-c",
                r#"{"quantityCap": -1}"#,
            ),
        ]
        .concat();
        let report = census(input.as_bytes()).unwrap();
        assert!(
            !report.to_string().contains("zq"),
            "an identifier or value leaked"
        );
        assert_eq!(
            report,
            json!({"events": 4, "classes": [
                {"eventType": CREATED, "outcome": "refused:write", "events": 1, "streams": 1},
                {"eventType": QUANTITY, "outcome": "accepted", "events": 1},
                {"eventType": QUANTITY, "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": QUANTITY, "outcome": "untracked:quantityCap", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn a_refused_update_to_a_tracked_activity_quarantines_its_stream() {
        let created = r#"{"catalogItemId": "zq-secret-c", "priceAmount": "1.00", "priceCurrencyCode": "USD"}"#;
        let input = [
            line(CREATED, LISTING, created),
            refused(QUANTITY, LISTING, r#"{"quantityCap": -2}"#),
            line(
                LISTING_PRICE,
                LISTING,
                r#"{"priceAmount": "2.00", "priceCurrencyCode": "EUR"}"#,
            ),
            // On the tracked activity from another stream, a field stall comes
            // before the write, so it is not a refused write.
            refused(
                QUANTITY,
                "marketplace.listing-zq-secret-b",
                r#"{"listingId": "zq-secret-a", "quantityCap": 1.5}"#,
            ),
        ]
        .concat();
        assert_eq!(
            census(input.as_bytes()).unwrap(),
            json!({"events": 4, "classes": [
                {"eventType": CREATED, "outcome": "accepted", "events": 1},
                {"eventType": LISTING_PRICE, "outcome": "deferred", "events": 1, "streams": 1},
                {"eventType": QUANTITY, "outcome": "refused:write", "events": 1, "streams": 1},
                {"eventType": QUANTITY, "outcome": "stalls:quantityCap", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn a_plan_level_refusal_stalls_even_on_an_untracked_activity() {
        let input = line(QUANTITY, LISTING, r#"{"listingId": 7}"#);
        assert_eq!(
            census(input.as_bytes()).unwrap(),
            json!({"events": 1, "classes": [
                {"eventType": QUANTITY, "outcome": "stalls:listingId", "events": 1, "streams": 1},
            ]})
        );
    }

    #[test]
    fn names_planner_fields_as_labels() {
        assert_eq!(reason("quantityRequested"), "quantityRequested");
        assert_eq!(reason("a b"), "a-b");
    }

    #[test]
    fn refuses_foreign_types_malformed_and_unterminated_input() {
        let refused = Err(REFUSED);
        assert_eq!(
            census(line("marketplace.unrelated", LISTING, "{}").as_bytes()),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": CREATED, "streamId": LISTING, "writeRefused": false, "eventId": "e"})
        );
        assert_eq!(census(extra.as_bytes()), refused);
        let missing = format!("{}\t{{}}\n", json!({"type": CREATED, "streamId": LISTING}));
        assert_eq!(census(missing.as_bytes()), refused);
        let text = format!(
            "{}\t{{}}\n",
            json!({"type": CREATED, "streamId": LISTING, "writeRefused": "false"})
        );
        assert_eq!(census(text.as_bytes()), refused);
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(CREATED, LISTING, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        let input = line(CREATED, LISTING, &big);
        assert_eq!(census(input.as_bytes()), Err(REFUSED));
    }
}
