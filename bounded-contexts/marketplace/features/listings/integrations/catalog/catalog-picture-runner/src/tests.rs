use super::*;
use serde_json::json;

/// The incumbent's handler file and the two helpers it reads arrays with,
/// pinned so a change to any of them fails here until it is mirrored.
const PICTURE: (usize, u64) = (4141, 0x8b03_6193_440c_49b3);
const HELPERS: [&str; 2] = [
    "export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}",
    "export function asStringArray(value: unknown): string[] {
  return asArray<unknown>(value).filter((entry): entry is string => typeof entry === \"string\");
}",
];

const AT: &str = "2026-12-01T00:00:00.000Z";
const ITEM: &str = "catalog.item-cat_1";

/// FNV-1a over the text, a stable fingerprint of the incumbent source.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 2,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

/// The picture a fact of the item stores, if any.
fn kept(kind: &str, payload: Value) -> Option<Value> {
    let Statement { item, picture, .. } = picture(&fact(kind, ITEM, payload)).unwrap().unwrap();
    assert_eq!(item, "cat_1");
    picture.map(|text| serde_json::from_str(&text).unwrap())
}

fn assets(sets: Value) -> Option<Value> {
    kept(ASSETS_SET, json!({"productAssetSets": sets}))
}

fn card(url: &str, width: Value, density: Value) -> Value {
    json!({"role": "search-card", "publicUrl": url, "width": width, "height": 9, "density": density})
}

/// A picture without a size.
fn plain(url: &str, srcset: Value) -> Option<Value> {
    Some(json!({"url": url, "srcset": srcset, "width": null, "height": null}))
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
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
    assert!(EVENT_TYPES.iter().all(|t| handlers.contains_key(*t)));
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
        "\"catalog.marketplace-catalog-picture-projection\": () =>\n            buildMarketplaceCatalogPictureProjectionHandlers(services.db),"
    ));
}

#[test]
fn the_incumbent_is_pinned() {
    let handlers = include_str!("../../catalog-picture.ts").replace("\r\n", "\n");
    assert_eq!(
        (handlers.len(), fnv(&handlers)),
        PICTURE,
        "the catalog picture handlers changed: revisit the port"
    );
    for (column, statement) in [
        ("asset", ASSET),
        ("first_image", FIRST_IMAGE),
        ("fallback", FALLBACK),
    ] {
        let text = statement.replace(column, "${column}");
        assert!(handlers.contains(&format!("`{text}`")), "{statement}");
    }
    assert!(handlers.contains(&format!(
        "CREATE UNLOGGED TABLE IF NOT EXISTS {} (",
        OWNED_TABLES[0]
    )));
    let mirror = include_str!(
        "../../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts"
    )
    .replace("\r\n", "\n");
    for helper in HELPERS {
        assert!(mirror.contains(helper), "{helper}");
    }
    assert!(mirror.contains(&format!(
        "export const CATALOG_ITEM_STREAM_PREFIX = \"{ITEM_STREAM_PREFIX}\";"
    )));
}

#[test]
fn each_fact_writes_its_own_column() {
    let planned = |kind| picture(&fact(kind, ITEM, json!({}))).unwrap().unwrap();
    for (kind, sql) in [
        (ASSETS_SET, ASSET),
        (IMAGES_SET, FIRST_IMAGE),
        (FALLBACK_SET, FALLBACK),
        (FALLBACK_CLEARED, FALLBACK),
    ] {
        // Without its member, each clears the column.
        let empty = Statement {
            sql,
            item: "cat_1".into(),
            picture: None,
        };
        assert_eq!(planned(kind), empty, "{kind}");
    }
}

#[test]
fn a_fact_that_is_not_an_item_s_is_refused() {
    let refused = |kind, stream, payload| picture(&fact(kind, stream, payload)).unwrap_err();
    // The payload is read before the stream.
    for data in [json!(null), json!([{}]), json!("x"), json!(1)] {
        assert_eq!(refused(IMAGES_SET, "catalog.brand-1", data), Refusal::Data);
    }
    for stream in ["catalog.brand-1", "catalog.item", "item-1", ""] {
        assert_eq!(
            refused(FALLBACK_CLEARED, stream, json!({})),
            Refusal::Stream
        );
    }
    // An id is whatever follows the prefix, even nothing.
    let bare = picture(&fact(FALLBACK_CLEARED, ITEM_STREAM_PREFIX, json!({})));
    assert_eq!(bare.unwrap().unwrap().item, "");
    // Another type plans nothing, whatever its payload.
    let other = fact("catalog.catalog-item.published", "x", json!(null));
    assert_eq!(picture(&other), Ok(None));
}

#[test]
fn the_first_picture_is_the_first_string() {
    let first = |urls: Value| kept(IMAGES_SET, json!({"imageUrls": urls}));
    assert_eq!(first(json!(["a", "b"])), plain("a", json!(null)));
    let mixed = json!([null, 1, " a\u{a0}", "b"]);
    assert_eq!(first(mixed), plain("a", json!(null)));
    // A blank first entry leaves the item without one.
    for none in [
        json!([]),
        json!(null),
        json!("a"),
        json!({"0": "a"}),
        json!(["", "b"]),
        json!(["\u{feff} "]),
    ] {
        assert_eq!(first(none.clone()), None, "{none}");
    }
}

#[test]
fn the_asset_is_the_first_set_with_a_card() {
    // The narrowest of density 1 is shown, and every width is offered in order.
    let sets = json!([
        {"variants": [{"role": "thumbnail", "publicUrl": "t", "width": 96, "density": 1}]},
        {"variants": [
            card("c", json!(448), json!(2)),
            {"role": "thumbnail", "publicUrl": "t", "width": 1, "density": 1},
            card(" b ", json!(336), json!(1)),
            card("a", json!(224), json!(1.0)),
        ]},
        {"variants": [card("later", json!(1), json!(1))]},
    ]);
    let whole = json!({"url": "a", "srcset": "a 224w, b 336w, c 448w", "width": 224, "height": 9});
    assert_eq!(assets(sets), Some(whole));
    // Without one of density 1 the narrowest is shown.
    let two =
        json!([{"variants": [card("w", json!(9), json!(2)), card("n", json!(8), json!("1"))]}]);
    let narrow = json!({"url": "n", "srcset": "n 8w, w 9w", "width": 8, "height": 9});
    assert_eq!(assets(two), Some(narrow));
    // Equal widths keep their order.
    let equal =
        json!([{"variants": [card("x", json!(5), json!(3)), card("y", json!(5), json!(3))]}]);
    assert_eq!(assets(equal).unwrap()["srcset"], json!("x 5w, y 5w"));
}

#[test]
fn a_size_is_a_whole_number_above_zero() {
    for (value, said) in [
        (json!(224), "224"),
        (json!(224.0), "224"),
        (json!(1e21), "1e+21"),
        (json!(9_007_199_254_740_993_u64), "9007199254740992"),
    ] {
        let sets = json!([{"variants": [card("a", value.clone(), json!(2))]}]);
        let payload = json!({"productAssetSets": sets});
        let Statement { picture, .. } = picture(&fact(ASSETS_SET, ITEM, payload)).unwrap().unwrap();
        let text = format!(r#"{{"height":9,"srcset":"a {said}w","url":"a","width":{said}}}"#);
        assert_eq!(picture, Some(text), "{value}");
    }
    // Anything else is no width: such a card sorts first and is not offered.
    for value in [
        json!(null),
        json!(0),
        json!(-0.0),
        json!(-3),
        json!(160.5),
        json!(5e-7),
        json!(true),
        json!("160"),
        json!([160]),
        json!({}),
    ] {
        let sets = json!([{"variants": [card("b", json!(2), json!(2)), card("a", value.clone(), json!(2))]}]);
        let shown = assets(sets).unwrap();
        assert_eq!(shown["url"], json!("a"), "{value}");
        assert_eq!(shown["width"], json!(null), "{value}");
        assert_eq!(shown["srcset"], json!("b 2w"), "{value}");
        // Nor is it a height.
        let tall =
            json!([{"variants": [{"role": "search-card", "publicUrl": "a", "height": value}]}]);
        assert_eq!(assets(tall), plain("a", json!(null)));
    }
}

#[test]
fn sets_without_a_card_clear_the_asset() {
    for sets in [
        json!([]),
        json!(null),
        json!("odd"),
        json!({"variants": []}),
        json!([{"variants": null}, null, 1, "x", [1]]),
        json!([{"variants": [{"role": "search-card"}, null, "x", [card("a", json!(1), json!(1))]]}]),
        json!([{"variants": [{"role": "Search-card", "publicUrl": "a"}, {"role": "search-card", "publicUrl": " "}]}]),
    ] {
        assert_eq!(assets(sets.clone()), None, "{sets}");
    }
}

#[test]
fn only_a_permanent_fallback_with_a_url_is_kept() {
    let set = |fallback: Value| kept(FALLBACK_SET, json!({"imageFallback": fallback}));
    let whole = json!({
        "url": " u ", "alt": "Card back", "usage": "permanent",
        "variants": {"card": {"oneX": " one ", "twoX": "two"}, "thumbnail": {"oneX": "small"}},
    });
    assert_eq!(set(whole), plain("u", json!("one 1x, two 2x")));
    // A missing source drops out.
    let part =
        json!({"url": "u", "usage": "permanent", "variants": {"card": {"oneX": 1, "twoX": "two"}}});
    assert_eq!(set(part), plain("u", json!("two 2x")));
    let bare = json!({"url": "u", "usage": "permanent", "variants": [{"card": {"oneX": "x"}}]});
    assert_eq!(set(bare), plain("u", json!(null)));
    for none in [
        json!({"url": "u", "usage": "loading-only"}),
        json!({"url": "u", "usage": "Permanent"}),
        json!({"url": "u"}),
        json!({"url": " ", "usage": "permanent"}),
        json!({"usage": "permanent"}),
        json!(null),
        json!("u"),
        json!([{"url": "u", "usage": "permanent"}]),
    ] {
        assert_eq!(set(none.clone()), None, "{none}");
    }
    // Clearing reads nothing of its payload.
    let ignored = json!({"imageFallback": {"url": "u", "usage": "permanent"}});
    assert_eq!(kept(FALLBACK_CLEARED, ignored), None);
}
