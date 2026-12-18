//! Read-only decode census for the Discovery Google Shopping feed-row cutover.
//!
//! stdin carries two sections separated by one empty line. The first holds one
//! line per stored Catalog fact the projection subscribes to, in global order:
//! a JSON header `{"type","streamId"}`, a tab, then the stored jsonb text. Each
//! fact is planned by the envelope the native runner uses. The second holds one
//! line per stored listing facts row (`sql::FACTS` for every listing), as
//! `{"text":{..},"int4":{..},"jsonb":{..}}` with each column's text output or
//! null. Each row is decoded as the runner's statement port decodes it and
//! built by the backend, as every refresh of that listing would be.
//!
//! stdout carries one JSON document of counts. Payload values, stream ids,
//! listing ids and item ids never reach the output; a refusal is named only by
//! the decoder's or builder's own reason.
//!
//! Fact classes:
//! - `accepted`: the native plan reproduces the incumbent's refresh request.
//! - `refused:wrong-stream`: both runners quarantine the stream; the native
//!   runner defers that stream's later facts (`deferred`).
//! - `stalls:<reason>`: the native runner stops the whole group at this fact
//!   until an operator hands it back (the incumbent binds a non-text item id or
//!   no-ops on a null one).
//! - `native-stalls:unreadable-payload`: the native page read cannot parse it.
//! - `incumbent-stalls:payload-not-object`: both page reads stop at it before
//!   any handler, so it neither plans nor quarantines its stream.
//!
//! Row classes (each refresh of the listing):
//! - `accepted`: the backend builds the row.
//! - `stalls:unreadable-jsonb`: the runner's JSONB column decode refuses it.
//! - `stalls:asset-order`, `stalls:image-host`: the runner stalls where the
//!   incumbent may apply.
//! - `quarantines:<reason>`: the runner quarantines the refreshing stream. The
//!   incumbent's builder throws on `asset-set` and `image-url`; `facts`,
//!   `json-<column>` and `duplicate-row` need inspection (see the README).
use chase_sets_discovery_feed_row_runner::{EVENT_TYPES, envelope};
use chase_sets_discovery_google_shopping_feed_row_projection::DecodeError;
use chase_sets_discovery_google_shopping_feed_row_projection::row::{Facts, RowError, build};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::{self, BufRead, Write};

// One stored fact or facts row never approaches this; a longer line is
// refused, not truncated.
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
    count: u64,
    keys: HashSet<String>,
}

/// A reason as a class label: lowercase words joined by hyphens.
fn reason(text: &str) -> String {
    text.split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}

fn classify_fact(kind: &str, stream: &str, data: Value) -> String {
    let fact = envelope::Fact {
        id: String::new(),
        stream: stream.to_owned(),
        version: 1,
        position: 1,
        kind: kind.to_owned(),
        payload: data,
        // Only read as text; any string plans.
        recorded_at: String::new(),
        occurred_at: String::new(),
        trace_id: None,
    };
    match envelope::plan(&fact) {
        Ok(_) => "accepted".into(),
        Err(DecodeError::WrongStream) => "refused:wrong-stream".into(),
        Err(DecodeError::InvalidPayload(why)) => format!("stalls:{}", reason(why)),
        Err(DecodeError::UnknownEvent) => "stalls:unknown-event".into(),
    }
}

/// The facts row as the runner's statement port returns it: text, parsed JSONB
/// and int4, SQL NULL as JSON null. `Err(None)` is a JSONB column the runner
/// cannot decode; `Err(Some)` is a malformed census line.
fn decode_row(groups: &Map<String, Value>) -> Result<Value, Option<&'static str>> {
    if groups.len() != 3 {
        return Err(Some(REFUSED));
    }
    let mut row = Map::new();
    let mut unreadable = false;
    for kind in ["text", "int4", "jsonb"] {
        let Some(Value::Object(columns)) = groups.get(kind) else {
            return Err(Some(REFUSED));
        };
        for (name, text) in columns {
            let value = match (kind, text) {
                (_, Value::Null) => Value::Null,
                ("text", Value::String(s)) => json!(s),
                ("int4", Value::String(s)) => json!(s.parse::<i32>().map_err(|_| Some(REFUSED))?),
                ("jsonb", Value::String(s)) => match serde_json::from_str::<Value>(s) {
                    Ok(v) => v,
                    Err(_) => {
                        unreadable = true;
                        Value::Null
                    }
                },
                _ => return Err(Some(REFUSED)),
            };
            if row.insert(name.clone(), value).is_some() {
                return Err(Some(REFUSED));
            }
        }
    }
    if unreadable {
        return Err(None);
    }
    Ok(Value::Object(row))
}

fn classify_row(row: Value) -> String {
    let facts = match Facts::from_row(row) {
        Ok(facts) => facts,
        Err(_) => return "quarantines:facts".into(),
    };
    // Indexing only decides crawlability, never a refusal.
    match build(&facts, true) {
        Ok(_) => "accepted".into(),
        Err(RowError::AssetOrder) => "stalls:asset-order".into(),
        Err(RowError::ImageHost) => "stalls:image-host".into(),
        Err(RowError::Facts) => "quarantines:facts".into(),
        Err(RowError::Json(column)) => format!("quarantines:json-{}", reason(column)),
        Err(RowError::AssetSet) => "quarantines:asset-set".into(),
        Err(RowError::ImageUrl) => "quarantines:image-url".into(),
    }
}

fn read_line(reader: &mut io::Take<impl BufRead>, line: &mut String) -> Result<bool, &'static str> {
    line.clear();
    reader.set_limit(LINE_LIMIT + 1);
    let read = reader.read_line(line).map_err(|_| REFUSED)?;
    if read == 0 {
        return Ok(false);
    }
    if read as u64 > LINE_LIMIT || !line.ends_with('\n') {
        return Err(REFUSED);
    }
    line.pop();
    Ok(true)
}

fn census(input: impl BufRead) -> Result<Value, &'static str> {
    let mut reader = input.take(LINE_LIMIT + 1);
    let mut line = String::new();

    let mut classes: BTreeMap<(&'static str, String), Class> = BTreeMap::new();
    // The runner quarantines a stream on a wrong-stream refusal and defers its
    // later facts, so those are not planned here either.
    let mut refused_streams: HashSet<String> = HashSet::new();
    let mut events = 0u64;
    loop {
        // The facts section must end with the empty separator line.
        if !read_line(&mut reader, &mut line)? {
            return Err(REFUSED);
        }
        if line.is_empty() {
            break;
        }
        let (header, payload) = line.split_once('\t').ok_or(REFUSED)?;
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
            Ok(data) if !data.is_object() => "incumbent-stalls:payload-not-object".to_owned(),
            Ok(_) if refused_streams.contains(&header.stream_id) => "deferred".to_owned(),
            Ok(data) => classify_fact(label, &header.stream_id, data),
        };
        if outcome == "refused:wrong-stream" {
            refused_streams.insert(header.stream_id.clone());
        }
        let counted = outcome != "accepted";
        let class = classes.entry((label, outcome)).or_default();
        class.count += 1;
        if counted {
            class.keys.insert(header.stream_id);
        }
    }

    let mut row_classes: BTreeMap<String, Class> = BTreeMap::new();
    let mut listings: HashSet<String> = HashSet::new();
    let mut rows = 0u64;
    while read_line(&mut reader, &mut line)? {
        let Ok(Value::Object(groups)) = serde_json::from_str::<Value>(&line) else {
            return Err(REFUSED);
        };
        let text = |name: &str| {
            groups
                .get("text")
                .and_then(|columns| columns.get(name))
                .and_then(Value::as_str)
                .map(str::to_owned)
        };
        let listing = text("listing_id");
        let item = text("catalog_catalog_item_id").unwrap_or_default();
        let outcome = match decode_row(&groups) {
            Err(Some(refused)) => return Err(refused),
            Err(None) => "stalls:unreadable-jsonb".to_owned(),
            // A second facts row for one listing is refused on every refresh.
            Ok(_) if listing.as_ref().is_some_and(|id| listings.contains(id)) => {
                "quarantines:duplicate-row".to_owned()
            }
            Ok(row) => classify_row(row),
        };
        if let Some(id) = listing {
            listings.insert(id);
        }
        rows += 1;
        let counted = outcome != "accepted";
        let class = row_classes.entry(outcome).or_default();
        class.count += 1;
        if counted {
            class.keys.insert(item);
        }
    }

    let classes: Vec<Value> = classes
        .into_iter()
        .map(|((event_type, outcome), class)| {
            let mut row = Map::new();
            row.insert("eventType".into(), event_type.into());
            let counted = outcome != "accepted";
            row.insert("outcome".into(), outcome.into());
            row.insert("events".into(), class.count.into());
            if counted {
                row.insert("streams".into(), (class.keys.len() as u64).into());
            }
            Value::Object(row)
        })
        .collect();
    let row_classes: Vec<Value> = row_classes
        .into_iter()
        .map(|(outcome, class)| {
            let mut row = Map::new();
            let counted = outcome != "accepted";
            row.insert("outcome".into(), outcome.into());
            row.insert("rows".into(), class.count.into());
            if counted {
                row.insert("items".into(), (class.keys.len() as u64).into());
            }
            Value::Object(row)
        })
        .collect();
    Ok(json!({
        "events": events,
        "refusedStreams": refused_streams.len() as u64,
        "classes": classes,
        "rows": rows,
        "rowClasses": row_classes,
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

    const ITEM: &str = "catalog.item-zq-secret-a";
    const FIXTURES: &str = include_str!("../../feed-row-projection-backend/feed-row-binds.ndjson");
    const INT4: [&str; 3] = [
        "listing_stream_version",
        "shipping_allowance_percentage_bps",
        "quantity_cap",
    ];
    const JSONB: [&str; 5] = [
        "selected_options",
        "image_urls",
        "product_asset_sets",
        "image_fallback",
        "product_schema",
    ];

    fn fact(event_type: &str, stream: &str, data: &str) -> String {
        format!(
            "{}\t{data}\n",
            json!({"type": event_type, "streamId": stream})
        )
    }

    /// A facts row from the backend's pinned fixtures.
    fn base() -> Value {
        serde_json::from_str::<Value>(FIXTURES.lines().next().unwrap()).unwrap()["facts"][0].clone()
    }

    /// The census line for a facts row: each column's text output, or null.
    fn row(facts: &Value) -> String {
        let mut groups = json!({"text": {}, "int4": {}, "jsonb": {}});
        for (name, value) in facts.as_object().unwrap() {
            let (kind, text) = if INT4.contains(&name.as_str()) {
                ("int4", value.as_i64().map(|n| json!(n.to_string())))
            } else if JSONB.contains(&name.as_str()) {
                ("jsonb", Some(json!(value.to_string())))
            } else {
                ("text", value.as_str().map(|s| json!(s)))
            };
            groups[kind][name] = text.unwrap_or(Value::Null);
        }
        format!("{groups}\n")
    }

    fn with(edit: impl FnOnce(&mut Value)) -> Value {
        let mut facts = base();
        facts["listing_id"] = json!(format!("zq-secret-listing-{}", next_id()));
        edit(&mut facts);
        facts
    }

    /// A distinct listing id per call.
    fn next_id() -> u64 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        NEXT.fetch_add(1, Ordering::Relaxed)
    }

    fn census_of(facts: &[String], rows: &[String]) -> Result<Value, &'static str> {
        let input = [facts.concat(), "\n".to_owned(), rows.concat()].concat();
        census(input.as_bytes())
    }

    fn find(classes: &Value, key: &str, outcome: &str) -> Option<Value> {
        classes
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["outcome"] == outcome && (key.is_empty() || c["eventType"] == key))
            .cloned()
    }

    #[test]
    fn counts_fact_classes_without_values() {
        let facts = [
            fact(
                "catalog.catalog-item.created",
                ITEM,
                r#"{"itemId": "zq-secret-a", "title": "Secret Title"}"#,
            ),
            fact("catalog.catalog-item.published", ITEM, "{}"),
            // A wrong stream quarantines it; its later facts defer.
            fact(
                "catalog.catalog-item.retired",
                "catalog.other-zq-secret-b",
                "{}",
            ),
            fact(
                "catalog.catalog-item.archived",
                "catalog.other-zq-secret-b",
                "{}",
            ),
            // A non-text item id stalls the group; the incumbent binds it.
            fact(
                "catalog.catalog-item.created",
                "catalog.item-zq-secret-c",
                r#"{"itemId": 7}"#,
            ),
            fact(
                "catalog.catalog-item.display-identity-resolved",
                "catalog.item-zq-secret-d",
                r#"{"catalogItemId": null}"#,
            ),
            fact(
                "catalog.catalog-item.created",
                "catalog.item-zq-secret-e",
                "[[[[",
            ),
            fact(
                "catalog.catalog-item.created",
                "catalog.item-zq-secret-f",
                "\"zq-secret\"",
            ),
        ];
        let report = census_of(&facts, &[]).unwrap();
        let text = report.to_string();
        for fragment in ["Secret Title", "zq-secret"] {
            assert!(!text.contains(fragment), "{fragment} leaked");
        }
        let classes = &report["classes"];
        assert_eq!(report["events"], 8);
        assert_eq!(report["refusedStreams"], 1);
        assert_eq!(report["rows"], 0);
        assert_eq!(report["rowClasses"], json!([]));
        assert_eq!(
            find(classes, "catalog.catalog-item.created", "accepted"),
            Some(
                json!({"eventType": "catalog.catalog-item.created", "outcome": "accepted", "events": 1})
            )
        );
        assert!(find(classes, "catalog.catalog-item.published", "accepted").is_some());
        assert_eq!(
            find(
                classes,
                "catalog.catalog-item.retired",
                "refused:wrong-stream"
            ),
            Some(
                json!({"eventType": "catalog.catalog-item.retired", "outcome": "refused:wrong-stream", "events": 1, "streams": 1})
            )
        );
        assert_eq!(
            find(classes, "catalog.catalog-item.archived", "deferred"),
            Some(
                json!({"eventType": "catalog.catalog-item.archived", "outcome": "deferred", "events": 1, "streams": 1})
            )
        );
        assert_eq!(
            find(classes, "catalog.catalog-item.created", "stalls:itemId"),
            Some(
                json!({"eventType": "catalog.catalog-item.created", "outcome": "stalls:itemId", "events": 1, "streams": 1})
            )
        );
        assert!(
            find(
                classes,
                "catalog.catalog-item.display-identity-resolved",
                "stalls:catalogItemId"
            )
            .is_some()
        );
        assert!(
            find(
                classes,
                "catalog.catalog-item.created",
                "native-stalls:unreadable-payload"
            )
            .is_some()
        );
        assert!(
            find(
                classes,
                "catalog.catalog-item.created",
                "incumbent-stalls:payload-not-object"
            )
            .is_some()
        );
    }

    #[test]
    fn a_non_object_payload_on_a_wrong_stream_quarantines_nothing() {
        let facts = [
            fact(
                "catalog.catalog-item.retired",
                "catalog.other-zq-secret-b",
                "[1]",
            ),
            fact(
                "catalog.catalog-item.retired",
                "catalog.other-zq-secret-b",
                "{}",
            ),
        ];
        let report = census_of(&facts, &[]).unwrap();
        assert_eq!(report["refusedStreams"], 1);
        assert_eq!(
            report["classes"],
            json!([
                {"eventType": "catalog.catalog-item.retired", "outcome": "incumbent-stalls:payload-not-object", "events": 1, "streams": 1},
                {"eventType": "catalog.catalog-item.retired", "outcome": "refused:wrong-stream", "events": 1, "streams": 1},
            ])
        );
    }

    #[test]
    fn classifies_each_listing_refresh_by_the_runner_decode_and_the_backend_build() {
        let accepted = with(|_| {});
        let variant = |width: Value| json!({"role": "catalog-detail", "publicUrl": "https://images.chasesets.com/a.jpg", "width": width});
        let rows = [
            row(&accepted),
            // A second facts row for the same listing.
            row(&accepted),
            row(&with(|f| {
                f["product_asset_sets"] = json!([{"variants": [variant(json!(300)), variant(json!("wide")), variant(json!(200))]}]);
            })),
            row(&with(|f| {
                f["product_asset_sets"] = json!([]);
                f["image_urls"] = json!(["https://xn--a.com/zq-secret"]);
            })),
            row(&with(|f| f["product_asset_sets"] = json!([null]))),
            row(&with(|f| f["image_urls"] = json!("zq-secret not json"))),
            row(&with(|f| f["price_amount"] = Value::Null)),
            {
                // A number beyond the double range: the runner's JSONB decode refuses it.
                let mut line: Value = serde_json::from_str(&row(&with(|_| {}))).unwrap();
                line["jsonb"]["image_fallback"] = json!("{\"zq-secret\": 1e400}");
                format!("{line}\n")
            },
        ];
        let report = census_of(&[], &rows).unwrap();
        let text = report.to_string();
        assert!(!text.contains("zq-secret"), "an identifier leaked");
        assert_eq!(report["rows"], 8);
        let classes = &report["rowClasses"];
        let expect = |outcome: &str, rows: u64| {
            let mut class = json!({"outcome": outcome, "rows": rows});
            if outcome != "accepted" {
                class["items"] = json!(1);
            }
            assert_eq!(find(classes, "", outcome), Some(class), "{outcome}");
        };
        expect("accepted", 1);
        expect("quarantines:duplicate-row", 1);
        expect("stalls:asset-order", 1);
        expect("stalls:image-host", 1);
        expect("quarantines:asset-set", 1);
        expect("quarantines:json-image-urls", 1);
        expect("quarantines:facts", 1);
        expect("stalls:unreadable-jsonb", 1);
        assert_eq!(classes.as_array().unwrap().len(), 8);
    }

    #[test]
    fn names_reasons_as_labels() {
        assert_eq!(reason("product_schema"), "product-schema");
        assert_eq!(reason("itemId"), "itemId");
    }

    #[test]
    fn refuses_foreign_types_malformed_rows_and_unterminated_input() {
        let refused = Err(REFUSED);
        // No separator after the facts section.
        assert_eq!(census(fact(EVENT_TYPES[0], ITEM, "{}").as_bytes()), refused);
        assert_eq!(census(&b""[..]), refused);
        assert_eq!(
            census_of(&[fact("catalog.category.created", ITEM, "{}")], &[]),
            refused
        );
        let extra = format!(
            "{}\t{{}}\n",
            json!({"type": EVENT_TYPES[0], "streamId": ITEM, "eventId": "e"})
        );
        assert_eq!(census_of(&[extra], &[]), refused);
        let good = row(&base());
        let mut line: Value = serde_json::from_str(&good).unwrap();
        for broken in [
            json!({"text": {}, "int4": {}}),
            json!({"text": {}, "int4": {}, "jsonb": {}, "numeric": {}}),
            json!({"text": {"quantity_cap": "1"}, "int4": {"quantity_cap": "1"}, "jsonb": {}}),
            json!({"text": {}, "int4": {"quantity_cap": "1.5"}, "jsonb": {}}),
            json!({"text": {"listing_id": 7}, "int4": {}, "jsonb": {}}),
            json!([]),
        ] {
            assert_eq!(
                census_of(&[], &[format!("{broken}\n")]),
                refused,
                "{broken}"
            );
        }
        line["int4"]["quantity_cap"] = json!("2147483648");
        assert_eq!(census_of(&[], &[format!("{line}\n")]), refused);
        assert_eq!(census_of(&[], &[good.trim_end().to_owned()]), refused);
        assert_eq!(
            census_of(&[], &[]).unwrap(),
            json!({"events": 0, "refusedStreams": 0, "classes": [], "rows": 0, "rowClasses": []})
        );
    }

    #[test]
    fn refuses_an_oversize_line_instead_of_truncating_it() {
        let big = format!(r#"{{"pad": "{}"}}"#, "x".repeat(LINE_LIMIT as usize));
        assert_eq!(
            census_of(&[fact(EVENT_TYPES[0], ITEM, &big)], &[]),
            Err(REFUSED)
        );
    }
}
