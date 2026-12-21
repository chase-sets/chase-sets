use super::*;
use serde_json::json;
use text::Text;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.item-i_1";
const ALL_SQL: [&str; 22] = [
    CREATED_SQL,
    BLUEPRINT_ASSIGNED_SQL,
    FIELD_VALUE_SET_SQL,
    FIELD_VALUE_CLEARED_SQL,
    CATEGORY_ASSIGNED_SQL,
    CATEGORY_REMOVED_SQL,
    PUBLISHED_SQL,
    METADATA_REVISED_SQL,
    TAGS_SET_SQL,
    IMAGE_URLS_SET_SQL,
    PRODUCT_ASSET_SETS_SET_SQL,
    IMAGE_FALLBACK_SET_SQL,
    IMAGE_FALLBACK_CLEARED_SQL,
    PRODUCT_REFERENCE_LINKED_SQL,
    TOUCH_SQL,
    ITEM_REFERENCE_LINKED_SQL,
    PRODUCT_REFERENCE_UNLINKED_SQL,
    ITEM_REFERENCE_UNLINKED_SQL,
    GTIN_LINKED_SQL,
    GTIN_UNLINKED_SQL,
    ARCHIVED_SQL,
    DRAFT_REMOVED_SQL,
];

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn payload() -> Value {
    json!({
        "itemId": "i_1",
        "languageCode": "EN-us",
        "title": " Pikachu ",
        "subtitle": { "defaultLocale": "en", "values": { "en": " raw ", "fr": "x" } },
        "description": "About",
    })
}

fn with(name: &str, value: Option<Value>) -> Value {
    let mut data = payload();
    let map = data.as_object_mut().unwrap();
    match value {
        Some(value) => map.insert(name.into(), value),
        None => map.remove(name),
    };
    data
}

fn planned(kind: &str, stream: &str, data: Value) -> Result<Option<Vec<Statement>>, Stop> {
    plan(&fact(kind, stream, data))
}

fn write(kind: &str, data: Value) -> Vec<Statement> {
    match planned(kind, STREAM, data) {
        Ok(Some(statements)) => statements,
        other => panic!("{other:?}"),
    }
}

fn single(kind: &str, data: Value) -> Statement {
    let mut statements = write(kind, data);
    assert_eq!(statements.len(), 1, "{kind}");
    statements.remove(0)
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn jsonb(value: &Option<String>) -> Value {
    serde_json::from_str(value.as_deref().unwrap()).unwrap()
}

fn resolved(value: Value) -> Result<String, Stop> {
    Text::coerce(Some(&value)).resolve("title")
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:catalog.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Catalog's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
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
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Catalog declares a replay-only group over the four tables, with no
/// revision of its own; its handler set is the module's own, unwrapped, so
/// it records no realtime patch.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-item-projection",
      handlers: buildCatalogItemProjectionHandlers(deps.db),
    }),"#
    ));
}

/// The statements are the incumbent's text, with their binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in ALL_SQL {
        let expected = match sql {
            TOUCH_SQL => 4,
            ARCHIVED_SQL => 2,
            _ => 1,
        };
        assert_eq!(
            incumbent.matches(&format!("`{sql}`")).count(),
            expected,
            "{sql}"
        );
    }
    assert_eq!(incumbent.matches("projectionDb.query(").count(), 26);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.item-";"#));
    assert_eq!(
        incumbent
            .matches("const itemId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
            .count(),
        20
    );
    // Both text handlers coerce, then bind the code first.
    assert_eq!(
        incumbent
            .matches(
                "      const titleI18n = coerceLocalizedTextMap(title);\n      const subtitleI18n = subtitle ? coerceLocalizedTextMap(subtitle) : null;\n      const descriptionI18n = coerceLocalizedTextMap(description ?? \"\");"
            )
            .count(),
        2
    );
    assert_eq!(
        incumbent
            .matches(
                "          normalizeLocaleCode(languageCode ?? \"en\"),\n          JSON.stringify(titleI18n),\n          resolveLocalizedTextMap(titleI18n),\n          subtitleI18n ? JSON.stringify(subtitleI18n) : null,\n          subtitleI18n ? resolveLocalizedTextMap(subtitleI18n) : null,\n          JSON.stringify(descriptionI18n),\n          resolveLocalizedTextMap(descriptionI18n),\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],"
            )
            .count(),
        2
    );
    assert!(incumbent.contains(
        "function coerceLocalizedTextMap(value: LocalizedTextMap | string): LocalizedTextMap {\n  return typeof value === \"string\" ? localizedTextMapFromEnglish(value) : value;\n}"
    ));
    for binds in [
        "[itemId, blueprintId, event.timing.recordedAt, event.streamVersion],",
        "[itemId, fieldId, JSON.stringify([{ fieldId, value }]), event.timing.recordedAt, event.streamVersion],",
        "[itemId, fieldId, event.timing.recordedAt, event.streamVersion],",
        "[itemId, JSON.stringify([categoryId]), event.timing.recordedAt, event.streamVersion],",
        "[itemId, categoryId, event.timing.recordedAt, event.streamVersion],",
        "[itemId, JSON.stringify(tags), event.timing.recordedAt, event.streamVersion],",
        "[itemId, JSON.stringify(imageUrls), event.timing.recordedAt, event.streamVersion],",
        "JSON.stringify(Array.isArray(productAssetSets) ? productAssetSets : []),",
        "[itemId, JSON.stringify(imageFallback), event.timing.recordedAt, event.streamVersion],",
        "JSON.stringify(Array.isArray(selectedOptions) ? selectedOptions : []),",
        "[providerKey, externalKey, itemId, event.timing.recordedAt],",
        "[gtin, itemId, productForm, event.timing.recordedAt],",
        "await projectionDb.query(`DELETE FROM catalog_item_gtins WHERE gtin = $1`, [gtin]);",
        "await projectionDb.query(`DELETE FROM catalog_items WHERE catalog_item_id = $1`, [itemId]);",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(
        incumbent
            .matches("[itemId, event.timing.recordedAt, event.streamVersion],")
            .count(),
        8
    );
    assert_eq!(incumbent.matches("[providerKey, externalKey],").count(), 2);
}

/// `localizedTextMapFromEnglish` normalizes `{ en: value }`: the trimmed text
/// when it is not blank.
#[test]
fn the_english_map_is_the_localization_contracts() {
    let core = include_str!("../../../../../../../contracts/localization/core.ts");
    assert!(core.contains(
        "export function localizedTextMapFromEnglish(value: string): LocalizedTextMap {\n  return normalizeLocalizedTextMap({\n    defaultLocale,\n    values: { en: value },\n  });\n}"
    ));
    assert!(core.contains(
        "  return value.values[requestedLocale] ?? value.values[value.defaultLocale] ?? value.values.en ?? \"\";"
    ));
    assert_eq!(
        Text::coerce(Some(&json!("  "))).json(),
        s(r#"{"defaultLocale":"en","values":{}}"#)
    );
    assert_eq!(
        Text::coerce(Some(&json!(" A\u{3000}"))).json(),
        s(r#"{"defaultLocale":"en","values":{"en":"A"}}"#)
    );
}

#[test]
fn created_upserts_the_coerced_texts_and_binds() {
    let statement = single(CREATED, payload());
    assert_eq!(statement.sql, CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("i_1"));
    assert_eq!(v[1], s("en-US"));
    assert_eq!(
        jsonb(&v[2]),
        json!({ "defaultLocale": "en", "values": { "en": "Pikachu" } })
    );
    assert_eq!(v[3], s("Pikachu"));
    // A stored map passes through as stored, untrimmed.
    assert_eq!(
        jsonb(&v[4]),
        json!({ "defaultLocale": "en", "values": { "en": " raw ", "fr": "x" } })
    );
    assert_eq!(v[5], s(" raw "));
    assert_eq!(
        jsonb(&v[6]),
        json!({ "defaultLocale": "en", "values": { "en": "About" } })
    );
    assert_eq!(v[7], s("About"));
    assert_eq!(v[8], s(AT));
    assert_eq!(v[9], s("4"));
    assert_eq!(v.len(), 10);
    // Created reads its id from the payload, whatever the stream.
    assert!(planned(CREATED, "catalog.items-x", payload()).is_ok());
}

#[test]
fn revised_takes_its_id_from_the_stream() {
    let statement = single(METADATA_REVISED, with("itemId", Some(json!("ignored"))));
    assert_eq!(statement.sql, METADATA_REVISED_SQL);
    assert_eq!(statement.values[0], s("i_1"));
    assert_eq!(statement.values.len(), 10);
}

#[test]
fn absent_and_falsy_texts_bind_as_the_incumbent_sends_them() {
    let mut data = with("title", None);
    let map = data.as_object_mut().unwrap();
    map.remove("languageCode");
    map.insert("subtitle".into(), json!(""));
    map.insert("description".into(), Value::Null);
    let v = single(CREATED, data).values;
    // An undefined title binds NULL, which the column refuses on both sides.
    assert_eq!((v[2].clone(), v[3].clone()), (None, s("")));
    assert_eq!(v[1], s("en"));
    assert_eq!((v[4].clone(), v[5].clone()), (None, None));
    let empty = json!({ "defaultLocale": "en", "values": {} });
    assert_eq!((jsonb(&v[6]), v[7].clone()), (empty, s("")));
    // Falsy stored values pass through and resolve empty.
    for falsy in [json!(null), json!(false), json!(0)] {
        let v = single(CREATED, with("description", Some(falsy.clone()))).values;
        let expected = if falsy.is_null() {
            s(r#"{"defaultLocale":"en","values":{}}"#)
        } else {
            Some(falsy.to_string())
        };
        assert_eq!((v[6].clone(), v[7].clone()), (expected, s("")), "{falsy}");
        let v = single(CREATED, with("subtitle", Some(falsy.clone()))).values;
        assert_eq!((v[4].clone(), v[5].clone()), (None, None), "{falsy}");
        let v = single(CREATED, with("title", Some(falsy.clone()))).values;
        assert_eq!(
            (v[2].clone(), v[3].clone()),
            (Some(falsy.to_string()), s(""))
        );
    }
    // A missing item id binds NULL, which PostgreSQL refuses.
    assert_eq!(single(CREATED, with("itemId", None)).values[0], None);
}

#[test]
fn stored_maps_resolve_as_javascript_reads_them() {
    let map = |values: Value, default: Option<Value>| {
        let mut m = json!({ "values": values });
        if let Some(d) = default {
            m["defaultLocale"] = d;
        }
        m
    };
    assert_eq!(
        resolved(map(json!({ "en": "E", "fr": "F" }), Some(json!("fr")))),
        Ok("E".into())
    );
    assert_eq!(
        resolved(map(json!({ "en": null, "fr": "F" }), Some(json!("fr")))),
        Ok("F".into())
    );
    assert_eq!(resolved(map(json!({ "fr": "F" }), None)), Ok(String::new()));
    assert_eq!(
        resolved(map(json!({ "undefined": "U" }), None)),
        Ok("U".into())
    );
    assert_eq!(
        resolved(map(json!({ "null": "N" }), Some(Value::Null))),
        Ok("N".into())
    );
    assert_eq!(
        resolved(map(json!({ "1.5": "D" }), Some(json!(1.5)))),
        Ok("D".into())
    );
    assert_eq!(
        resolved(map(json!({ "true": "T" }), Some(json!(true)))),
        Ok("T".into())
    );
    assert_eq!(resolved(map(json!({ "en": 7 }), None)), Ok("7".into()));
    assert_eq!(
        resolved(map(json!({ "en": false }), None)),
        Ok("false".into())
    );
    assert_eq!(resolved(map(json!({ "en": "" }), None)), Ok(String::new()));
    // An own key that shadows an inherited one is read; an inherited one is not modelled.
    assert_eq!(
        resolved(map(json!({ "toString": "S" }), Some(json!("toString")))),
        Ok("S".into())
    );
    assert_eq!(
        resolved(map(json!({}), Some(json!("constructor")))),
        Err(Stop::Unresolved("title"))
    );
    assert_eq!(
        resolved(map(
            json!({ "constructor": null }),
            Some(json!("constructor"))
        )),
        Ok(String::new())
    );
    assert_eq!(
        resolved(map(json!({}), Some(json!(["en"])))),
        Err(Stop::Unresolved("title"))
    );
    assert_eq!(
        resolved(map(json!("text"), None)),
        Err(Stop::Unresolved("title"))
    );
    assert_eq!(
        resolved(map(json!(["a"]), None)),
        Err(Stop::Unresolved("title"))
    );
    assert_eq!(
        resolved(map(json!({ "en": ["a"] }), None)),
        Err(Stop::ArrayBind("title"))
    );
    assert_eq!(
        resolved(map(json!({ "en": { "a": 1 } }), None)),
        Err(Stop::ObjectBind("title"))
    );
    // An array has `Array.prototype.values`, which holds no locale.
    assert_eq!(resolved(json!(["a"])), Ok(String::new()));
    // Reading a locale from an undefined or null `values` throws.
    for throws in [json!({}), json!({ "values": null }), json!(5), json!(true)] {
        assert_eq!(resolved(throws.clone()), Err(Stop::Poison), "{throws}");
    }
}

#[test]
fn a_language_code_is_normalized_or_throws() {
    for (code, expected) in [
        (json!(" EN-latn-us "), Ok("en-Latn-US".to_owned())),
        (json!("ja"), Ok("ja".to_owned())),
        (json!("jp"), Err(Stop::Poison)),
        (json!(""), Err(Stop::Poison)),
        (json!("e"), Err(Stop::Poison)),
        (json!(7), Err(Stop::Poison)),
        (json!(["en"]), Err(Stop::Poison)),
        (json!("en-\u{17f}t"), Err(Stop::ForeignLocale)),
    ] {
        assert_eq!(text::language(Some(&code)), expected, "{code}");
    }
    assert_eq!(text::language(Some(&Value::Null)), Ok("en".into()));
    assert_eq!(text::language(None), Ok("en".into()));
}

#[test]
fn single_column_updates_bind_by_stream_id() {
    let base = |sql| Statement {
        sql,
        values: vec![s("i_1"), s(AT), s("4")],
    };
    for (kind, sql) in [
        (PUBLISHED, PUBLISHED_SQL),
        (RETIRED, ARCHIVED_SQL),
        (ARCHIVED, ARCHIVED_SQL),
        (IMAGE_FALLBACK_CLEARED, IMAGE_FALLBACK_CLEARED_SQL),
    ] {
        assert_eq!(single(kind, json!({})), base(sql), "{kind}");
    }
    assert_eq!(
        single(DRAFT_REMOVED, json!({})),
        Statement {
            sql: DRAFT_REMOVED_SQL,
            values: vec![s("i_1")]
        }
    );
    assert_eq!(
        single(BLUEPRINT_ASSIGNED, json!({ "blueprintId": 7 })).values,
        vec![s("i_1"), s("7"), s(AT), s("4")]
    );
    assert_eq!(
        single(CATEGORY_REMOVED, json!({})).values,
        vec![s("i_1"), None, s(AT), s("4")]
    );
}

#[test]
fn json_columns_bind_their_text() {
    let v = single(
        FIELD_VALUE_SET,
        json!({ "fieldId": "f", "value": { "b": [1.5] } }),
    )
    .values;
    assert_eq!(v[1], s("f"));
    assert_eq!(
        jsonb(&v[2]),
        json!([{ "fieldId": "f", "value": { "b": [1.5] } }])
    );
    // Undefined members are left out; null is kept.
    let v = single(FIELD_VALUE_SET, json!({ "value": null })).values;
    assert_eq!(
        (v[1].clone(), v[2].clone()),
        (None, s(r#"[{"value":null}]"#))
    );
    assert_eq!(single(FIELD_VALUE_SET, json!({})).values[2], s("[{}]"));
    assert_eq!(single(CATEGORY_ASSIGNED, json!({})).values[1], s("[null]"));
    assert_eq!(
        single(CATEGORY_ASSIGNED, json!({ "categoryId": "c" })).values[1],
        s(r#"["c"]"#)
    );
    for (kind, member) in [
        (TAGS_SET, "tags"),
        (IMAGE_URLS_SET, "imageUrls"),
        (IMAGE_FALLBACK_SET, "imageFallback"),
    ] {
        assert_eq!(single(kind, json!({})).values[1], None, "{kind}");
        assert_eq!(single(kind, json!({ member: null })).values[1], s("null"));
        assert_eq!(
            single(kind, json!({ member: ["a", 2] })).values[1],
            s(r#"["a",2]"#)
        );
    }
    for value in [json!({}), json!({ "productAssetSets": { "a": 1 } })] {
        assert_eq!(single(PRODUCT_ASSET_SETS_SET, value).values[1], s("[]"));
    }
    assert_eq!(
        single(
            PRODUCT_ASSET_SETS_SET,
            json!({ "productAssetSets": [{ "k": 1 }] })
        )
        .values[1],
        s(r#"[{"k":1}]"#)
    );
}

#[test]
fn references_write_then_touch_the_item() {
    let touch = Statement {
        sql: TOUCH_SQL,
        values: vec![s("i_1"), s(AT), s("4")],
    };
    let keys = json!({ "providerKey": "p", "externalKey": "e", "selectedOptions": "x" });
    assert_eq!(
        write(PRODUCT_REFERENCE_LINKED, keys.clone()),
        vec![
            Statement {
                sql: PRODUCT_REFERENCE_LINKED_SQL,
                values: vec![s("p"), s("e"), s("i_1"), s("[]"), s(AT)],
            },
            Statement {
                sql: TOUCH_SQL,
                values: vec![s("i_1"), s(AT), s("4")],
            },
        ]
    );
    assert_eq!(
        write(ITEM_REFERENCE_LINKED, keys.clone()),
        vec![
            Statement {
                sql: ITEM_REFERENCE_LINKED_SQL,
                values: vec![s("p"), s("e"), s("i_1"), s(AT)],
            },
            Statement {
                sql: TOUCH_SQL,
                values: vec![s("i_1"), s(AT), s("4")],
            },
        ]
    );
    for (kind, sql) in [
        (PRODUCT_REFERENCE_UNLINKED, PRODUCT_REFERENCE_UNLINKED_SQL),
        (ITEM_REFERENCE_UNLINKED, ITEM_REFERENCE_UNLINKED_SQL),
    ] {
        let planned = write(kind, keys.clone());
        assert_eq!(
            planned[0],
            Statement {
                sql,
                values: vec![s("p"), s("e")]
            }
        );
        assert_eq!(planned[1], touch);
        assert_eq!(planned.len(), 2);
    }
}

#[test]
fn gtins_link_by_stream_and_unlink_by_gtin_alone() {
    assert_eq!(
        single(GTIN_LINKED, json!({ "gtin": "0123", "productForm": null })).values,
        vec![s("0123"), s("i_1"), None, s(AT)]
    );
    // The unlink reads no id, so any stream is accepted.
    assert_eq!(
        planned(GTIN_UNLINKED, "catalog.items-x", json!({ "gtin": 123 })),
        Ok(Some(vec![Statement {
            sql: GTIN_UNLINKED_SQL,
            values: vec![s("123")]
        }]))
    );
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A stream without the item prefix throws in every handler but created
    // and the GTIN unlink, even beside a member this port stalls on.
    let mut stalling = payload();
    for key in [
        "blueprintId",
        "fieldId",
        "categoryId",
        "providerKey",
        "gtin",
    ] {
        stalling[key] = json!(["x"]);
    }
    for kind in EVENT_TYPES
        .into_iter()
        .filter(|k| ![CREATED, GTIN_UNLINKED].contains(k))
    {
        assert_eq!(
            planned(kind, "catalog.items-i_1", stalling.clone()),
            Err(Stop::Poison),
            "{kind}"
        );
    }
    // Any throw while the binds are built wins over any stall among them.
    for kind in [CREATED, METADATA_REVISED] {
        let mut data = with("itemId", Some(json!(["x"])));
        data["languageCode"] = json!("en-\u{17f}t");
        data["title"] = json!({ "values": { "en": { "a": 1 } } });
        data["description"] = json!({ "values": null });
        assert_eq!(
            planned(kind, STREAM, data.clone()),
            Err(Stop::Poison),
            "{kind}"
        );
        data["description"] = json!("d");
        data["subtitle"] = json!(5);
        assert_eq!(
            planned(kind, STREAM, data.clone()),
            Err(Stop::Poison),
            "{kind}"
        );
        data["subtitle"] = Value::Null;
        data["languageCode"] = json!("jp");
        assert_eq!(planned(kind, STREAM, data), Err(Stop::Poison), "{kind}");
    }
}

#[test]
fn shapes_this_port_does_not_build_stall() {
    assert_eq!(planned(CREATED, STREAM, json!("text")), Err(Stop::Data));
    assert_eq!(planned(PUBLISHED, STREAM, json!([1])), Err(Stop::Data));
    assert_eq!(
        planned(CREATED, STREAM, with("itemId", Some(json!(["a"])))),
        Err(Stop::ArrayBind("itemId"))
    );
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("languageCode", Some(json!("\u{17f}v")))
        ),
        Err(Stop::ForeignLocale)
    );
    assert_eq!(
        planned(
            METADATA_REVISED,
            STREAM,
            with("title", Some(json!({ "values": { "en": ["a"] } })))
        ),
        Err(Stop::ArrayBind("title"))
    );
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("description", Some(json!({ "values": "x" })))
        ),
        Err(Stop::Unresolved("description"))
    );
    for (kind, key) in [
        (BLUEPRINT_ASSIGNED, "blueprintId"),
        (FIELD_VALUE_SET, "fieldId"),
        (FIELD_VALUE_CLEARED, "fieldId"),
        (CATEGORY_REMOVED, "categoryId"),
        (GTIN_LINKED, "gtin"),
        (GTIN_UNLINKED, "gtin"),
        (PRODUCT_REFERENCE_LINKED, "externalKey"),
        (ITEM_REFERENCE_UNLINKED, "providerKey"),
    ] {
        let mut data = json!({ "providerKey": "p", "externalKey": "e", "gtin": "g" });
        data[key] = json!({ "a": 1 });
        let expected = match key {
            "blueprintId" => Stop::ObjectBind("blueprintId"),
            "fieldId" => Stop::ObjectBind("fieldId"),
            "categoryId" => Stop::ObjectBind("categoryId"),
            "gtin" => Stop::ObjectBind("gtin"),
            "externalKey" => Stop::ObjectBind("externalKey"),
            _ => Stop::ObjectBind("providerKey"),
        };
        assert_eq!(planned(kind, STREAM, data), Err(expected), "{kind}");
    }
    assert_eq!(
        planned("catalog.catalog-item.viewed", STREAM, json!(1)),
        Ok(None)
    );
}
