//! Read-only decode census for the Discovery market projection cutover.
//!
//! stdin carries one line per stored fact the group subscribes to, member by
//! member in the group's order (Identity, Catalog, Inventory, Checkout,
//! Marketplace, Ordering), each in its source's global order. Each line is a
//! JSON header `{"type","streamId","version"}`, a tab, then the stored jsonb
//! text. Each fact is planned by the runner's own payload reads
//! (`decode::check`). Product Measure Publication parts are staged in memory
//! as the runner stages them, and each completion is assembled from them by
//! the runner's `measures::assemble`. stdout carries one JSON document of
//! counts keyed by event type and outcome class. Payload values and stream,
//! account, listing, offer and review identifiers never reach the output.
//!
//! Classes:
//! - `accepted`: every payload read that can stop the native handler passes.
//! - `stalls:<field>`: a value the incumbent may coerce (a non-string slug
//!   part, topic or patch id, or JSON text `serde_json` refuses). The native
//!   group stalls at it until an operator hands it back; the incumbent
//!   applies it. An offer update stalls only when its offer row exists, which
//!   the census does not know, so it is counted.
//! - `poisons:<field>`: a read that throws in the incumbent (a stream id with
//!   another prefix, a non-string slug id, missing purchase limits, an
//!   invalid certification number, scoring fact or Product Measure
//!   Publication, a remaining line list that is not an array). Both runners
//!   quarantine the stream.
//! - `refused:<field>`: a NULL key the target refuses on both runners before
//!   the read that would stall. Both quarantine the stream.
//! - `deferred`: a later fact in a stream that member quarantined.
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler.
//!
//! Stops that depend on stored rows rather than the payload are not
//! classified here: a target row a statement refuses on both runners, a NULL
//! id a statement returns, and the feed row refresh's item pages (the feed
//! row census reads those).
use chase_sets_discovery_market_projection_runner::decode::{
    self, MEASURES_RESOLVED, PUBLICATION_COMPLETED, PUBLICATION_PART, Plan, Stop,
};
use chase_sets_discovery_market_projection_runner::{
    CATALOG_EVENT_TYPES, CHECKOUT_EVENT_TYPES, IDENTITY_EVENT_TYPES, INVENTORY_EVENT_TYPES,
    MARKETPLACE_EVENT_TYPES, ORDERING_EVENT_TYPES, measures,
};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{self, BufRead, Write};

// One stored fact never approaches this; a longer line is refused, not truncated.
const LINE_LIMIT: u64 = 4 << 20;
const REFUSED: &str = "census input refused";
const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

struct Header {
    event_type: String,
    stream_id: String,
    version: i64,
}

/// Exactly `{"type": string, "streamId": string, "version": positive safe integer}`.
fn parse_header(text: &str) -> Option<Header> {
    let Value::Object(map) = serde_json::from_str::<Value>(text).ok()? else {
        return None;
    };
    if map.len() != 3 {
        return None;
    }
    let version = map
        .get("version")?
        .as_i64()
        .filter(|v| (1..=MAX_SAFE_INTEGER).contains(v))?;
    Some(Header {
        event_type: map.get("type")?.as_str()?.to_owned(),
        stream_id: map.get("streamId")?.as_str()?.to_owned(),
        version,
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

/// The Catalog member's staged Product Measure Publication parts, by stream
/// and version, as `event_projection_measure_publication_parts` holds them
/// under the subscription's checkpoint key.
#[derive(Default)]
struct Staging {
    parts: HashMap<String, BTreeMap<i64, Value>>,
}

impl Staging {
    /// The runner's Catalog statements after its payload reads pass.
    fn apply(&mut self, kind: &str, stream: &str, version: i64, data: &Value) -> Result<(), Stop> {
        let invalid = |_| Stop::Poison("publication");
        match kind {
            PUBLICATION_PART => {
                let staged = self.parts.entry(stream.to_owned()).or_default();
                // The upsert keeps an identical part and refuses another one.
                match staged.get(&version) {
                    Some(existing) if existing != data => Err(Stop::Poison("stagedPart")),
                    _ => {
                        staged.insert(version, data.clone());
                        Ok(())
                    }
                }
            }
            PUBLICATION_COMPLETED => {
                let completion = measures::completion(data).map_err(invalid)?;
                let first = version - completion.part_count;
                let parts: Vec<(i64, Value)> = self
                    .parts
                    .get(stream)
                    .map(|staged| {
                        staged
                            .range(first..version)
                            .map(|(v, p)| (*v, p.clone()))
                            .collect()
                    })
                    .unwrap_or_default();
                measures::assemble(stream, version, data, &parts).map_err(invalid)?;
                self.purge(stream, version);
                Ok(())
            }
            MEASURES_RESOLVED => {
                self.purge(stream, version);
                Ok(())
            }
            _ => Ok(()),
        }
    }

    fn purge(&mut self, stream: &str, version: i64) {
        if let Some(staged) = self.parts.get_mut(stream) {
            staged.retain(|v, _| *v > version);
        }
    }
}

fn label(kind: &str) -> Option<&'static str> {
    IDENTITY_EVENT_TYPES
        .iter()
        .chain(CATALOG_EVENT_TYPES.iter())
        .chain(INVENTORY_EVENT_TYPES.iter())
        .chain(CHECKOUT_EVENT_TYPES.iter())
        .chain(MARKETPLACE_EVENT_TYPES.iter())
        .chain(ORDERING_EVENT_TYPES.iter())
        .find(|t| **t == kind)
        .copied()
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    // Each member quarantines a stream on a poison or refused write and defers
    // its later facts; the members' streams never share a name.
    let mut quarantined: HashSet<String> = HashSet::new();
    let mut staging = Staging::default();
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
        let kind = label(&header.event_type).ok_or(REFUSED)?;
        events += 1;
        let outcome = match serde_json::from_str::<Value>(payload) {
            Err(_) => "native-stalls:unreadable-payload".to_owned(),
            // Both page reads refuse it before any handler, in any stream.
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object".to_owned(),
            Ok(_) if quarantined.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => match decode::check(kind, &header.stream_id, header.version, &data) {
                Plan::Writes => staging
                    .apply(kind, &header.stream_id, header.version, &data)
                    .map_or_else(stop, |()| "accepted".to_owned()),
                Plan::Refused(field) => format!("refused:{field}"),
                Plan::Stops(s) => stop(s),
            },
        };
        if outcome.starts_with("refused:") || outcome.starts_with("poisons:") {
            quarantined.insert(header.stream_id.clone());
        }
        let counted = outcome != "accepted";
        let class = classes.entry((kind, outcome)).or_default();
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

    const CREATED: &str = "identity.account.created";
    const PROFILE: &str = "identity.account.profile-updated";
    const CONFIRMED: &str = "checkout.sell-list.checkout-confirmed";
    const LISTING: &str = "marketplace.listing.created";
    const LIMITS: &str = "marketplace.listing.purchase-limits-updated";
    const CERTIFIED: &str = "marketplace.listing.certification-number-set";
    const SUBMITTED: &str = "marketplace.offer.submitted";
    const PAUSED: &str = "marketplace.offer.paused";
    const REVIEW: &str = "marketplace.review.submitted";
    const SCORING: &str = "marketplace.review-scoring.disposition-projected.v1";
    const MEASURES: &str = "catalog.product-measures-zq-secret-item";

    fn line(event_type: &str, stream: &str, version: i64, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream, "version": version})
        )
    }

    fn product(id: &str) -> Value {
        json!({
            "catalogItemId": "zq-secret-item",
            "productId": id,
            "measureVersion": "zq-v1",
            "unitLengthInches": 1,
            "unitWidthInches": 1,
            "unitHeightInches": 1,
            "unitWeightOunces": 1,
            "selectedOptions": [],
            "physicalFlags": ["rigid"],
            "stackBehavior": "non-stackable",
            "source": "profile",
            "confidence": "measured",
        })
    }

    fn publication(digest: &str) -> Vec<String> {
        let (a, b) = (product("zq-p1"), product("zq-p2"));
        vec![
            line(
                PUBLICATION_PART,
                MEASURES,
                1,
                &json!({"catalogItemId": "zq-secret-item", "partIndex": 0, "products": [a]}).to_string(),
            ),
            line(
                PUBLICATION_PART,
                MEASURES,
                2,
                &json!({"catalogItemId": "zq-secret-item", "partIndex": 1, "products": [b]}).to_string(),
            ),
            line(
                PUBLICATION_COMPLETED,
                MEASURES,
                3,
                &json!({"catalogItemId": "zq-secret-item", "partCount": 2, "productCount": 2, "productsDigest": digest}).to_string(),
            ),
        ]
    }

    fn sorted(mut classes: Vec<Value>) -> Vec<Value> {
        classes.sort_by_key(|c| (c["eventType"].to_string(), c["outcome"].to_string()));
        classes
    }

    #[test]
    fn counts_every_class_without_values() {
        let digest = measures::digest(&[product("zq-p1"), product("zq-p2")]);
        let mut input = vec![
            line(
                CREATED,
                "identity.account-zq-a",
                1,
                r#"{"accountId": "zq-a", "displayName": "zq name"}"#,
            ),
            line(
                CREATED,
                "identity.account-zq-b",
                1,
                r#"{"accountId": "zq-b", "displayName": 5}"#,
            ),
            line(CREATED, "identity.account-zq-c", 1, r#"{"accountId": 7}"#),
            line(PROFILE, "zq-elsewhere-d", 2, r#"{"displayName": "zq"}"#),
            line(PROFILE, "zq-elsewhere-d", 3, r#"{"displayName": "zq"}"#),
        ];
        input.extend(publication(&digest));
        // Another stream's completion whose digest disagrees quarantines it.
        input.extend(
            publication(&"0".repeat(64))
                .into_iter()
                .map(|l| l.replace("zq-secret-item", "zq-other-item")),
        );
        input.extend([
            line(CONFIRMED, "checkout.sell-list-zq-s", 1, r#"{"remainingLineQuantities": []}"#),
            line(CONFIRMED, "checkout.sell-list-zq-t", 1, r#"{"remainingLineQuantities": "zq"}"#),
            line(CONFIRMED, "checkout.sell-list-zq-u", 1, r#"{"remainingLineQuantities": [null]}"#),
            line(LISTING, "marketplace.listing-zq-l1", 1, r#"{"listingId": "zq-l1", "productId": "zq-p", "itemTitle": "zq", "gradedCard": "{\"grade\": 9}"}"#),
            line(LISTING, "marketplace.listing-zq-l2", 1, r#"{"listingId": "zq-l2", "productId": "zq-p", "itemTitle": 5}"#),
            line(LISTING, "marketplace.listing-zq-l3", 1, r#"{"listingId": "zq-l3", "productId": "zq-p", "gradedCard": "{"}"#),
            line(LISTING, "marketplace.listing-zq-l4", 1, r#"{"listingId": "zq-l4", "productId": "zq-p", "productMeasureSnapshot": "zq not json"}"#),
            line(LISTING, "marketplace.listing-zq-l5", 1, r#"{"listingId": 7, "productId": "zq-p"}"#),
            line(LIMITS, "marketplace.listing-zq-l6", 2, r#"{"purchaseLimits": null}"#),
            line(CERTIFIED, "marketplace.listing-zq-l7", 2, r#"{"certificationNumber": ""}"#),
            line(SUBMITTED, "marketplace.offer-zq-o1", 1, r#"{"offerId": null}"#),
            line(SUBMITTED, "marketplace.offer-zq-o2", 1, r#"{"offerId": 7}"#),
            line(PAUSED, "marketplace.offer-zq-o3", 2, r#"{}"#),
            line(REVIEW, "marketplace.review-zq-r1", 1, r#"{"reviewId": "zq-r1"}"#),
            line(REVIEW, "marketplace.review-zq-r2", 1, r#"{"reviewId": "zq-r2", "subjectAccountId": 7}"#),
            line(SCORING, "marketplace.review-scoring-zq-x", 1, r#"{"orderId": "zq"}"#),
            line(PAUSED, "marketplace.offer-zq-o4", 2, "[[[["),
            line(PAUSED, "marketplace.offer-zq-o5", 2, "\"zq-secret\""),
        ]);
        let report = census(input.concat().as_bytes()).unwrap();
        assert!(
            !report.to_string().contains("zq"),
            "an identifier or value leaked"
        );
        let row = |t: &str, o: &str, events: u64| {
            if o == "accepted" {
                json!({"eventType": t, "outcome": o, "events": events})
            } else {
                json!({"eventType": t, "outcome": o, "events": events, "streams": 1})
            }
        };
        assert_eq!(report["events"], 29);
        assert_eq!(
            report["classes"].as_array().unwrap().clone(),
            sorted(vec![
                row(CREATED, "accepted", 1),
                row(CREATED, "stalls:displayName", 1),
                row(CREATED, "poisons:accountId", 1),
                row(PROFILE, "poisons:streamId", 1),
                row(PROFILE, "deferred", 1),
                row(PUBLICATION_PART, "accepted", 4),
                row(PUBLICATION_COMPLETED, "accepted", 1),
                row(PUBLICATION_COMPLETED, "poisons:publication", 1),
                row(CONFIRMED, "accepted", 1),
                row(CONFIRMED, "stalls:remainingLineQuantities", 1),
                row(CONFIRMED, "poisons:remainingLineQuantities", 1),
                row(LISTING, "accepted", 1),
                row(LISTING, "stalls:itemTitle", 1),
                row(LISTING, "stalls:gradedCard", 1),
                row(LISTING, "stalls:productMeasureSnapshot", 1),
                row(LISTING, "poisons:listingId", 1),
                row(LIMITS, "poisons:purchaseLimits", 1),
                row(CERTIFIED, "poisons:certificationNumber", 1),
                row(SUBMITTED, "refused:offerId", 1),
                row(SUBMITTED, "stalls:offerId", 1),
                row(PAUSED, "accepted", 1),
                row(PAUSED, "native-stalls:unreadable-payload", 1),
                row(PAUSED, "incumbent-stalls:payload-not-object", 1),
                row(REVIEW, "refused:subjectAccountId", 1),
                row(REVIEW, "stalls:subjectAccountId", 1),
                row(SCORING, "poisons:disposition", 1),
            ])
        );
    }

    #[test]
    fn a_completion_without_its_staged_parts_poisons() {
        let digest = measures::digest(&[product("zq-p1"), product("zq-p2")]);
        let input = publication(&digest)[2..].concat();
        let report = census(input.as_bytes()).unwrap();
        assert_eq!(
            report["classes"],
            json!([{"eventType": PUBLICATION_COMPLETED, "outcome": "poisons:publication", "events": 1, "streams": 1}])
        );
    }

    #[test]
    fn refuses_foreign_types_malformed_headers_and_unterminated_input() {
        let refused = Err(REFUSED);
        assert_eq!(
            census(line("identity.unrelated", "s", 1, "{}").as_bytes()),
            refused
        );
        for header in [
            json!({"type": CREATED, "streamId": "s"}),
            json!({"type": CREATED, "streamId": "s", "version": 0}),
            json!({"type": CREATED, "streamId": "s", "version": "1"}),
            json!({"type": CREATED, "streamId": "s", "version": 9_007_199_254_740_992_i64}),
            json!({"type": CREATED, "streamId": "s", "version": 1, "x": 1}),
        ] {
            assert_eq!(census(format!("{header}\t{{}}\n").as_bytes()), refused);
        }
        assert_eq!(census(&b"{}\n"[..]), refused);
        let unterminated = line(CREATED, "s", 1, "{}");
        assert_eq!(census(unterminated.trim_end().as_bytes()), refused);
        assert_eq!(
            census(&b""[..]).unwrap(),
            json!({"events": 0, "classes": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        assert_eq!(census(line(CREATED, "s", 1, &big).as_bytes()), Err(REFUSED));
    }
}
