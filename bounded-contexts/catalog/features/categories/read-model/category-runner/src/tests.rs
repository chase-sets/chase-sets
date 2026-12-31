use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.category-cat_1";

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
        "categoryId": "cat_1",
        "key": "sealed",
        "name": "Sealed",
        "description": { "defaultLocale": "en", "values": { "en": " Boxes and packs ", "fr-ca": "Scellé" } },
        "parentCategoryId": "cat_0",
        "displayOrder": 3,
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

fn planned(kind: &str, stream: &str, data: Value) -> Result<Option<Statement>, Stop> {
    plan(&fact(kind, stream, data))
}

fn write(kind: &str, data: Value) -> Statement {
    match planned(kind, STREAM, data) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn jsonb(value: &Option<String>) -> Value {
    serde_json::from_str(value.as_deref().unwrap()).unwrap()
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

/// Catalog lists no group for this projection, so it owns no tables and has
/// no revision or reset of its own; its handler set is the categories
/// module's own, unwrapped.
#[test]
fn the_context_lists_no_group_and_the_handlers_are_unwrapped() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    assert!(OWNED_TABLES.is_empty());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-category-projection",
      handlers: buildCategoryProjectionHandlers(deps.db),
    }),"#
    ));
}

/// The statements are the incumbent's text, with their binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        CREATED_SQL,
        REVISED_SQL,
        PUBLISHED_SQL,
        DEPRECATED_SQL,
        ARCHIVED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 5);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.category-";"#));
    let category_binds = |facts: &str| {
        r#"        [
          categoryId,
          key,
          JSON.stringify(nameI18n),
          resolveLocalizedTextMap(nameI18n),
          JSON.stringify(descriptionI18n),
          resolveLocalizedTextMap(descriptionI18n),
          parentCategoryId,
          displayOrder,
          FACTS,
          event.timing.recordedAt,
        ],"#
        .replace("FACTS", facts)
    };
    let created = incumbent.find("\"catalog.category.created\"").unwrap();
    let revised = incumbent.find("\"catalog.category.revised\"").unwrap();
    let published = incumbent.find("\"catalog.category.published\"").unwrap();
    for (handler, facts) in [
        (
            &incumbent[created..revised],
            "JSON.stringify(marketplaceFacts ?? {})",
        ),
        (
            &incumbent[revised..published],
            "marketplaceFacts === undefined ? null : JSON.stringify(marketplaceFacts)",
        ),
    ] {
        assert_eq!(
            handler.matches(&category_binds(facts)).count(),
            1,
            "{facts}"
        );
    }
    assert_eq!(
        incumbent
            .matches("const categoryId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
            .count(),
        4
    );
    // The name is coerced before the description; either may throw.
    assert_eq!(
        incumbent
            .matches(
                "const nameI18n = coerceLocalizedTextMap(name);\n      const descriptionI18n = coerceLocalizedTextMap(description ?? \"\");"
            )
            .count(),
        2
    );
    assert_eq!(
        incumbent
            .matches("        categoryId,\n        event.timing.recordedAt,\n      ]);")
            .count(),
        3
    );
}

#[test]
fn created_upserts_the_coerced_texts_and_binds() {
    let statement = write(CREATED, payload());
    assert_eq!(statement.sql, CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("cat_1"));
    assert_eq!(v[1], s("sealed"));
    assert_eq!(
        jsonb(&v[2]),
        json!({ "defaultLocale": "en", "values": { "en": "Sealed" } })
    );
    assert_eq!(v[3], s("Sealed"));
    assert_eq!(
        jsonb(&v[4]),
        json!({ "defaultLocale": "en", "values": { "en": "Boxes and packs", "fr-CA": "Scellé" } })
    );
    assert_eq!(v[5], s("Boxes and packs"));
    assert_eq!(v[6], s("cat_0"));
    assert_eq!(v[7], s("3"));
    assert_eq!(v[8], s("{}"));
    assert_eq!(v[9], s(AT));
}

#[test]
fn revised_takes_its_id_from_the_stream() {
    let statement = write(REVISED, with("categoryId", Some(json!("ignored"))));
    assert_eq!(statement.sql, REVISED_SQL);
    assert_eq!(statement.values[0], s("cat_1"));
    assert_eq!(statement.values[8], None);
    assert_eq!(statement.values.len(), 10);
}

/// What is said of a category for marketplaces is kept as it was written, whatever
/// its shape. Only a revision can leave it as it was.
#[test]
fn marketplace_facts_are_kept_as_written() {
    let named = r#"{"ebay":{"gameName":"Flesh and Blood"}}"#;
    for (facts, created, revised) in [
        (None, "{}", None),
        (Some("null"), "{}", s("null")),
        (Some("{}"), "{}", s("{}")),
        (Some(named), named, s(named)),
        (Some(r#"[1.0,"x"]"#), r#"[1,"x"]"#, s(r#"[1,"x"]"#)),
        (Some(r#""text""#), r#""text""#, s(r#""text""#)),
        (Some("false"), "false", s("false")),
    ] {
        let sent = facts.map(|facts| serde_json::from_str(facts).unwrap());
        let kept = |kind| write(kind, with("marketplaceFacts", sent.clone())).values[8].clone();
        assert_eq!(kept(CREATED), s(created), "{facts:?}");
        assert_eq!(kept(REVISED), revised, "{facts:?}");
    }
}

#[test]
fn a_status_change_updates_by_stream_id() {
    for (kind, sql) in [
        (PUBLISHED, PUBLISHED_SQL),
        (DEPRECATED, DEPRECATED_SQL),
        (ARCHIVED, ARCHIVED_SQL),
    ] {
        assert_eq!(
            write(kind, json!({})),
            Statement {
                sql,
                values: vec![s("cat_1"), s(AT)]
            }
        );
    }
}

#[test]
fn absent_texts_and_scalars_bind_as_the_incumbent_sends_them() {
    let mut data = with("name", None);
    data["description"] = Value::Null;
    data["key"] = json!(7);
    data["parentCategoryId"] = Value::Null;
    data["displayOrder"] = json!(1.5);
    let v = write(CREATED, data).values;
    let empty = json!({ "defaultLocale": "en", "values": {} });
    assert_eq!((jsonb(&v[2]), v[3].clone()), (empty.clone(), s("")));
    assert_eq!((jsonb(&v[4]), v[5].clone()), (empty, s("")));
    assert_eq!(v[1], s("7"));
    assert_eq!(v[6], None);
    // An order PostgreSQL cannot read as an integer fails on both sides.
    assert_eq!(v[7], s("1.5"));
    for (order, text) in [
        (json!(true), "true"),
        (json!(1e21), "1e+21"),
        (json!(-0.0), "0"),
    ] {
        assert_eq!(
            write(CREATED, with("displayOrder", Some(order))).values[7],
            s(text)
        );
    }
    // A missing id or order binds NULL, which PostgreSQL also refuses.
    assert_eq!(write(CREATED, with("categoryId", None)).values[0], None);
    assert_eq!(write(CREATED, with("displayOrder", None)).values[7], None);
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A stream without the category prefix throws in every handler but created.
    for kind in [REVISED, PUBLISHED, DEPRECATED, ARCHIVED] {
        let mut data = payload();
        data["key"] = json!(["x"]);
        assert_eq!(
            planned(kind, "catalog.categories-cat_1", data),
            Err(Stop::Poison)
        );
    }
    assert!(planned(CREATED, "catalog.categories-cat_1", payload()).is_ok());
    // A localized key normalizeLocaleCode throws on, even beside a stall.
    let mut data = with(
        "name",
        Some(json!({ "values": { "english": "Sealed", "é": "x" } })),
    );
    data["key"] = json!({ "a": 1 });
    assert_eq!(planned(CREATED, STREAM, data), Err(Stop::Poison));
    // Across the two maps, in either order: a foreign locale this port stalls
    // on in one map does not hide the other map's throw.
    let foreign = json!({ "values": { "en": "Sealed", "fr-é": "x" } });
    let throws = json!({ "values": { "english": "x" } });
    for kind in [CREATED, REVISED] {
        assert_eq!(
            planned(kind, STREAM, with("name", Some(foreign.clone()))),
            Err(Stop::ForeignLocale)
        );
        let mut data = with("name", Some(foreign.clone()));
        data["description"] = throws.clone();
        assert_eq!(planned(kind, STREAM, data), Err(Stop::Poison));
        let mut data = with("name", Some(throws.clone()));
        data["description"] = foreign.clone();
        assert_eq!(planned(kind, STREAM, data), Err(Stop::Poison));
    }
}

#[test]
fn shapes_this_port_does_not_build_stall() {
    assert_eq!(planned(CREATED, STREAM, json!("text")), Err(Stop::Data));
    assert_eq!(planned(PUBLISHED, STREAM, json!([1])), Err(Stop::Data));
    assert_eq!(
        planned(CREATED, STREAM, with("key", Some(json!(["a"])))),
        Err(Stop::ArrayBind("key"))
    );
    assert_eq!(
        planned(
            REVISED,
            STREAM,
            with("parentCategoryId", Some(json!({ "a": 1 })))
        ),
        Err(Stop::ObjectBind("parentCategoryId"))
    );
    assert_eq!(
        planned(CREATED, STREAM, with("displayOrder", Some(json!([1])))),
        Err(Stop::ArrayBind("displayOrder"))
    );
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("name", Some(json!({ "values": { "ß-x": "a" } })))
        ),
        Err(Stop::ForeignLocale)
    );
    assert_eq!(
        planned("catalog.category.viewed", STREAM, json!(1)),
        Ok(None)
    );
}
