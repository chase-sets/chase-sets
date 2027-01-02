use super::*;
use serde_json::json;

/// The incumbent's handler file, pinned so a change to it fails here until it is mirrored.
const HANDLERS: (usize, u64) = (1744, 0x0510_ffe2_29fd_f4b7);

const AT: &str = "2026-12-01T00:00:00.000Z";

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "catalog.reference-artwork-ref_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn kept(payload: Value) -> Artwork {
    artwork(&fact(ARTWORK_SET, payload)).unwrap().unwrap()
}

fn logo(picture: Value) -> Option<String> {
    kept(json!({"referenceRecordId": "ref_1", "logo": picture})).logo
}

fn some(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:discovery.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Discovery's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(REPLAY.subscription));
    assert_eq!(s["handlerKind"], json!("projection"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(REPLAY.checkpoint));
    assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
    assert_eq!(
        s["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let handlers = s["handlers"].as_object().unwrap();
    assert_eq!(handlers.len(), EVENT_TYPES.len());
    assert!(handlers.contains_key(ARTWORK_SET));
}

#[test]
fn the_group_declares_a_truncating_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    // No reset of the group's own, and the incumbent handlers over the target.
    let index = include_str!("../../../../../../index.ts").replace("\r\n", "\n");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
    assert!(index.contains(
        "\"catalog.discovery-reference-artwork-projection\": () =>
          buildDiscoveryReferenceArtworkProjectionHandlers(services.db),"
    ));
}

#[test]
fn the_incumbent_is_pinned() {
    let handlers = include_str!("../../reference-artwork.ts").replace("\r\n", "\n");
    assert_eq!(
        (handlers.len(), fnv(&handlers)),
        HANDLERS,
        "the reference artwork handlers changed: revisit the port"
    );
    assert!(handlers.contains(&format!("`{UPSERT}`")));
    assert!(handlers.contains(&format!("CREATE TABLE IF NOT EXISTS {} (", OWNED_TABLES[0])));
}

#[test]
fn a_fact_keeps_what_a_page_shows_of_both_pictures() {
    let picture = |name: &str| {
        json!({
            "url": format!("/{name}.webp"), "width": 300, "height": 120,
            "sourceUrl": "https://images.scrydex.com/x", "sourceHash": "sha256:1",
        })
    };
    let both = json!({"referenceRecordId": "ref_1", "logo": picture("l"), "symbol": picture("s")});
    let row = Artwork {
        id: some("ref_1"),
        logo: some(r#"{"url":"/l.webp","width":300,"height":120}"#),
        symbol: some(r#"{"url":"/s.webp","width":300,"height":120}"#),
    };
    assert_eq!(kept(both), row);
    // A fact carries both, so one it leaves out is cleared.
    let cleared = json!({"referenceRecordId": "ref_1", "logo": null});
    let empty = Artwork {
        id: some("ref_1"),
        logo: None,
        symbol: None,
    };
    assert_eq!(kept(cleared), empty);
}

#[test]
fn a_picture_javascript_counts_as_false_is_none() {
    for none in [json!(null), json!(false), json!(0), json!(-0.0), json!("")] {
        assert_eq!(logo(none.clone()), None, "{none}");
    }
    // Anything else is a picture without the members it lacks.
    for odd in [
        json!(true),
        json!(1),
        json!(5e-324),
        json!(" "),
        json!("url"),
        json!([]),
        json!(["url"]),
        json!({}),
        json!({"Url": "x"}),
    ] {
        assert_eq!(logo(odd.clone()), some("{}"), "{odd}");
    }
}

#[test]
fn members_are_written_as_json_stringify_writes_them() {
    for (picture, text) in [
        (
            json!({"height": 1e21, "width": 5e-7, "url": null}),
            r#"{"url":null,"width":5e-7,"height":1e+21}"#,
        ),
        (
            json!({"url": {"bb": [1.0, true], "c": "\u{2028}\""}, "width": "300"}),
            "{\"url\":{\"bb\":[1,true],\"c\":\"\u{2028}\\\"\"},\"width\":\"300\"}",
        ),
        (
            json!({"width": 9_007_199_254_740_993_u64, "height": -0.0}),
            r#"{"width":9007199254740992,"height":0}"#,
        ),
    ] {
        assert_eq!(logo(picture), some(text));
    }
}

#[test]
fn the_id_is_the_payload_s_as_node_postgres_binds_it() {
    let id = |value: Value| kept(json!({"referenceRecordId": value})).id;
    assert_eq!(id(json!("")), some(""));
    assert_eq!(id(json!(7.0)), some("7"));
    assert_eq!(id(json!(true)), some("true"));
    assert_eq!(id(json!(["a", null])), some(r#"{"a",NULL}"#));
    // In the payload's own order.
    assert_eq!(id(json!({"c": 2, "bb": 1})), some(r#"{"c":2,"bb":1}"#));
    // The table refuses a row without one, which quarantines its stream.
    assert_eq!(id(json!(null)), None);
    assert_eq!(kept(json!({})).id, None);
}

#[test]
fn a_payload_that_is_no_object_is_refused_and_another_type_passed_over() {
    for data in [json!(null), json!([{}]), json!("x"), json!(1)] {
        let refused = artwork(&fact(ARTWORK_SET, data.clone()));
        assert_eq!(refused, Err(NotAnObject), "{data}");
        let other = fact("catalog.reference-data-record.published", data);
        assert_eq!(artwork(&other), Ok(None));
    }
}
