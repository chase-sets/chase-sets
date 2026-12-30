use super::*;
use serde_json::json;

/// The incumbent's handler file and the two helpers it reads arrays with,
/// pinned so a change to any of them fails here until it is mirrored.
const PICTURE: (usize, u64) = (5052, 0xab76_61b9_c7ef_6db7);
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

/// What a fact of the item binds after its id.
fn bound(kind: &str, payload: Value) -> Vec<Option<String>> {
    let Statement { values, .. } = picture(&fact(kind, ITEM, payload)).unwrap().unwrap();
    assert_eq!(values[0].as_deref(), Some("cat_1"));
    values[1..].to_vec()
}

fn assets(sets: Value) -> Vec<Option<String>> {
    bound(ASSETS_SET, json!({"productAssetSets": sets}))
}

fn thumb(url: &str, width: Value, density: Value) -> Value {
    json!({"role": "thumbnail", "publicUrl": url, "width": width, "density": density})
}

fn all(values: &[Option<&str>]) -> Vec<Option<String>> {
    values.iter().map(|v| v.map(str::to_owned)).collect()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:checkout.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Checkout's worker graph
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
    let index = include_str!("../../../../../../index.ts");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
    assert!(index.contains(
        "\"catalog.checkout-catalog-picture-projection\": () => buildCheckoutCatalogPictureProjectionHandlers(services.db),"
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
    for statement in [FIRST_IMAGE, ASSET, FALLBACK] {
        assert!(handlers.contains(&format!("`{statement}`")), "{statement}");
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
fn each_fact_writes_its_own_columns() {
    let planned = |kind, payload| {
        let Statement { sql, values } = picture(&fact(kind, ITEM, payload)).unwrap().unwrap();
        assert_eq!(values.len(), sql.matches('$').count());
        sql
    };
    assert_eq!(planned(IMAGES_SET, json!({})), FIRST_IMAGE);
    assert_eq!(planned(ASSETS_SET, json!({})), ASSET);
    assert_eq!(planned(FALLBACK_SET, json!({})), FALLBACK);
    assert_eq!(planned(FALLBACK_CLEARED, json!({})), FALLBACK);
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
    // A stream with another prefix quarantines whatever its widths are.
    let odd = json!({"productAssetSets": [{"variants": [thumb("u", json!("1"), json!(1))]}]});
    assert_eq!(refused(ASSETS_SET, "x", odd), Refusal::Stream);
    // An id is whatever follows the prefix, even nothing.
    let bare = picture(&fact(FALLBACK_CLEARED, ITEM_STREAM_PREFIX, json!({})));
    assert_eq!(bare.unwrap().unwrap().values[0].as_deref(), Some(""));
    // Another type plans nothing, whatever its payload.
    let other = fact("catalog.catalog-item.published", "x", json!(null));
    assert_eq!(picture(&other), Ok(None));
}

#[test]
fn the_first_picture_is_the_first_string() {
    let first = |urls: Value| bound(IMAGES_SET, json!({"imageUrls": urls})).remove(0);
    assert_eq!(first(json!(["a", "b"])).as_deref(), Some("a"));
    assert_eq!(
        first(json!([null, 1, " a\u{a0}", "b"])).as_deref(),
        Some("a")
    );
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
    assert_eq!(bound(IMAGES_SET, json!({})), all(&[None]));
}

#[test]
fn the_asset_is_the_first_set_with_a_thumbnail() {
    // The narrowest of density 1 is shown, and every width is offered in order.
    let sets = json!([
        {"variants": [{"role": "detail", "publicUrl": "d", "width": 640, "density": 1}]},
        {"variants": [
            thumb("c", json!(320), json!(2)),
            {"role": "detail", "publicUrl": "d", "width": 1, "density": 1},
            thumb(" b ", json!(240), json!(1)),
            thumb("a", json!(160), json!(1.0)),
        ]},
        {"variants": [thumb("later", json!(1), json!(1))]},
    ]);
    assert_eq!(
        assets(sets),
        all(&[Some("a"), Some("a 160w, b 240w, c 320w")])
    );
    // Without one of density 1 the narrowest is shown.
    let two =
        json!([{"variants": [thumb("w", json!(9), json!(2)), thumb("n", json!(8), json!("1"))]}]);
    assert_eq!(assets(two), all(&[Some("n"), Some("n 8w, w 9w")]));
    // Equal widths keep their order.
    let equal =
        json!([{"variants": [thumb("x", json!(5), json!(3)), thumb("y", json!(5), json!(3))]}]);
    assert_eq!(assets(equal), all(&[Some("x"), Some("x 5w, y 5w")]));
}

#[test]
fn a_width_that_is_not_above_zero_is_shown_but_not_offered() {
    for width in [json!(null), json!(0), json!(-0.0), json!(-3), json!(false)] {
        let sets = json!([{"variants": [thumb("a", width.clone(), json!(1))]}]);
        assert_eq!(assets(sets), all(&[Some("a"), None]), "{width}");
    }
    let missing = json!([{"variants": [{"role": "thumbnail", "publicUrl": "a"}, thumb("b", json!(-1), json!(2))]}]);
    assert_eq!(assets(missing), all(&[Some("b"), None]));
    for (width, said) in [
        (json!(true), "a 1w"),
        (json!(160.5), "a 160.5w"),
        (json!(1e21), "a 1e+21w"),
        (json!(5e-7), "a 5e-7w"),
        (json!(9_007_199_254_740_993_u64), "a 9007199254740992w"),
    ] {
        let sets = json!([{"variants": [thumb("a", width, json!(2))]}]);
        assert_eq!(assets(sets), all(&[Some("a"), Some(said)]));
    }
}

#[test]
fn a_width_number_would_convert_is_refused_only_where_it_is_read() {
    for width in [json!("160"), json!(""), json!([160]), json!({})] {
        let read =
            json!({"productAssetSets": [{"variants": [thumb("a", width.clone(), json!(1))]}]});
        let refused = picture(&fact(ASSETS_SET, ITEM, read)).unwrap_err();
        assert_eq!(refused, Refusal::Width, "{width}");
        // Not on another role, without a url, or in a set after the shown one.
        let unread = json!([
            {"variants": [
                {"role": "detail", "publicUrl": "d", "width": width},
                thumb(" ", width.clone(), json!(1)),
                {"role": "thumbnail", "width": width},
            ]},
            {"variants": [thumb("a", json!(1), json!(1))]},
            {"variants": [thumb("b", width.clone(), json!(1))]},
        ]);
        assert_eq!(assets(unread), all(&[Some("a"), Some("a 1w")]), "{width}");
    }
}

#[test]
fn sets_without_a_thumbnail_clear_the_asset() {
    for sets in [
        json!([]),
        json!(null),
        json!("odd"),
        json!({"variants": []}),
        json!([{"variants": null}, null, 1, "x", [1]]),
        json!([{"variants": [{"role": "thumbnail"}, null, "x", [thumb("a", json!(1), json!(1))]]}]),
        json!([{"variants": [{"role": "Thumbnail", "publicUrl": "a"}, {"role": "thumbnail", "publicUrl": 1}]}]),
    ] {
        assert_eq!(assets(sets.clone()), all(&[None, None]), "{sets}");
    }
    assert_eq!(bound(ASSETS_SET, json!({})), all(&[None, None]));
}

#[test]
fn a_fallback_needs_a_url() {
    let set = |fallback: Value| bound(FALLBACK_SET, json!({"imageFallback": fallback}));
    let whole = json!({
        "url": " u ", "alt": " Card back ", "usage": "permanent",
        "variants": {"thumbnail": {"oneX": " one ", "twoX": "two"}},
    });
    let said = [
        Some("u"),
        Some("Card back"),
        Some("one 1x, two 2x"),
        Some("true"),
    ];
    assert_eq!(set(whole), all(&said));
    // A missing source drops out, and only the exact usage is permanent.
    let part = json!({
        "url": "u", "alt": " ", "usage": "Permanent",
        "variants": {"thumbnail": {"oneX": 1, "twoX": "two"}},
    });
    assert_eq!(
        set(part),
        all(&[Some("u"), None, Some("two 2x"), Some("false")])
    );
    let bare = json!({"url": "u", "alt": 1, "usage": "permanent", "variants": [{"oneX": "x"}]});
    assert_eq!(set(bare), all(&[Some("u"), None, None, Some("true")]));
    // Without a url nothing is kept, not even the mark.
    let nothing = all(&[None, None, None, Some("false")]);
    for none in [
        json!({"alt": "a", "usage": "permanent"}),
        json!({"url": " ", "usage": "permanent"}),
        json!(null),
        json!("u"),
        json!([{"url": "u"}]),
    ] {
        assert_eq!(set(none.clone()), nothing, "{none}");
    }
    assert_eq!(bound(FALLBACK_SET, json!({})), nothing);
    // Clearing reads nothing of its payload.
    let ignored = json!({"imageFallback": {"url": "u", "usage": "permanent"}});
    assert_eq!(bound(FALLBACK_CLEARED, ignored), nothing);
}
