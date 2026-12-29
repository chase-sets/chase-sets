use super::*;
use serde_json::json;

/// The incumbent's handlers, pinned so a change to them fails here until it is mirrored.
const HANDLERS: (usize, u64) = (1498, 0x519b_1102_56a1_42dd);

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

/// What a fact of the item keeps, and in which column.
fn kept(kind: &str, payload: Value) -> Option<(&'static str, Option<String>)> {
    let statement = keep(&fact(kind, ITEM, payload)).unwrap()?;
    assert_eq!(statement.item, "cat_1");
    Some((statement.sql, statement.value))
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
        format!("projection-group:ordering.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Ordering's worker graph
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
fn the_group_declares_a_replay_only_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    // No reset of the group's own, and the incumbent handlers over the target.
    let index = include_str!("../../../../../../index.ts").replace("\r\n", "\n");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
    assert!(index.contains(
        "\"catalog.ordering-catalog-card-variant-projection\": () =>
            buildOrderingCatalogCardVariantProjectionHandlers(services.db),"
    ));
}

#[test]
fn the_incumbent_is_pinned() {
    let file = include_str!("../../card-variant.ts").replace("\r\n", "\n");
    let from = file
        .find("export function buildOrderingCatalogCardVariantProjectionHandlers(")
        .unwrap();
    let handlers = &file[from..file.find("/** An item is missing").unwrap()];
    assert_eq!(
        (handlers.len(), fnv(handlers)),
        HANDLERS,
        "the card variant handlers changed: revisit the port"
    );
    for (column, statement) in [
        ("blueprint_id", KEEP_BLUEPRINT),
        ("card_variant", KEEP_VARIANT),
    ] {
        // The table's name holds the column's.
        let (table, rest) = statement.split_once('(').unwrap();
        let template = format!("{table}({}", rest.replace(column, "${column}"));
        assert!(handlers.contains(&format!("`{template}`")), "{template}");
    }
    assert!(file.contains(&format!(
        "CREATE UNLOGGED TABLE IF NOT EXISTS {} (",
        OWNED_TABLES[0]
    )));
    let ids = include_str!("../../../../../../../../contracts/catalog-seed/ids.ts");
    assert!(ids.contains(&format!(
        "    cardVariant: \"{CARD_VARIANT_FIELD}\" as SeedFieldId,"
    )));
    let mirror = include_str!(
        "../../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts"
    );
    assert!(mirror.contains(&format!(
        "export const CATALOG_ITEM_STREAM_PREFIX = \"{ITEM_STREAM_PREFIX}\";"
    )));
}

#[test]
fn each_fact_keeps_its_own_column() {
    let blueprint = kept(BLUEPRINT_ASSIGNED, json!({"blueprintId": "bpr_1"}));
    assert_eq!(blueprint, Some((KEEP_BLUEPRINT, some("bpr_1"))));
    let set = json!({"fieldId": CARD_VARIANT_FIELD, "value": "Reverse Holo"});
    assert_eq!(
        kept(FIELD_SET, set.clone()),
        Some((KEEP_VARIANT, some("Reverse Holo")))
    );
    // A cleared field keeps nothing, whatever value the fact carries.
    assert_eq!(kept(FIELD_CLEARED, set), Some((KEEP_VARIANT, None)));
}

#[test]
fn a_text_is_kept_as_it_is_and_a_blank_one_as_nothing() {
    let set = |value: Value| {
        let (_, value) = kept(
            FIELD_SET,
            json!({"fieldId": CARD_VARIANT_FIELD, "value": value}),
        )?;
        value
    };
    assert_eq!(set(json!(" Holo\u{a0}")), some(" Holo\u{a0}"));
    for none in [
        json!(""),
        json!(" \u{feff}\u{a0}\t"),
        json!(null),
        json!(1),
        json!(true),
        json!(["Holo"]),
        json!({"value": "Holo"}),
    ] {
        assert_eq!(set(none.clone()), None, "{none}");
        let blueprint = kept(BLUEPRINT_ASSIGNED, json!({"blueprintId": none}));
        assert_eq!(blueprint, Some((KEEP_BLUEPRINT, None)));
    }
    assert_eq!(
        kept(BLUEPRINT_ASSIGNED, json!({})),
        Some((KEEP_BLUEPRINT, None))
    );
    let missing = kept(FIELD_SET, json!({"fieldId": CARD_VARIANT_FIELD}));
    assert_eq!(missing, Some((KEEP_VARIANT, None)));
}

#[test]
fn a_fact_of_another_field_or_type_is_passed_over() {
    for field in [
        json!("fld_seed_rarity"),
        json!(null),
        json!([CARD_VARIANT_FIELD]),
    ] {
        for kind in [FIELD_SET, FIELD_CLEARED] {
            assert_eq!(kept(kind, json!({"fieldId": field, "value": "Rare"})), None);
            // Its stream is not read.
            let stray = fact(kind, "catalog.brand-1", json!({"fieldId": field}));
            assert_eq!(keep(&stray), Ok(None));
        }
    }
    assert_eq!(kept(FIELD_SET, json!({})), None);
    let other = fact("catalog.catalog-item.published", "x", json!(null));
    assert_eq!(keep(&other), Ok(None));
}

#[test]
fn a_fact_that_is_not_an_item_s_is_refused() {
    // The payload is read before the stream.
    for data in [json!(null), json!([{}]), json!("x"), json!(1)] {
        for kind in EVENT_TYPES {
            let refused = keep(&fact(kind, "catalog.brand-1", data.clone()));
            assert_eq!(refused, Err(Refusal::Data));
        }
    }
    let of_variant = json!({"fieldId": CARD_VARIANT_FIELD, "value": "Holo"});
    for stream in ["catalog.brand-1", "catalog.item", "item-1", ""] {
        for kind in EVENT_TYPES {
            let refused = keep(&fact(kind, stream, of_variant.clone()));
            assert_eq!(refused, Err(Refusal::Stream));
        }
    }
    // An id is whatever follows the prefix, even nothing.
    let bare = keep(&fact(BLUEPRINT_ASSIGNED, ITEM_STREAM_PREFIX, json!({})));
    assert_eq!(bare.unwrap().unwrap().item, "");
}
