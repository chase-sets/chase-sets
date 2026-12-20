use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.dimension-dim_1";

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
        "dimensionId": "dim_1",
        "key": "finish",
        "name": "Card face",
        "description": { "defaultLocale": "en", "values": { "en": " The face ", "fr-ca": "Face" } },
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

fn writes(kind: &str, data: Value) -> Vec<Statement> {
    match planned(kind, STREAM, data) {
        Ok(Some(statements)) => statements,
        other => panic!("{other:?}"),
    }
}

fn write(kind: &str, data: Value) -> Statement {
    let mut statements = writes(kind, data);
    assert_eq!(statements.len(), 1);
    statements.remove(0)
}

fn option() -> Value {
    json!({
        "optionId": "opt_1",
        "code": "holo",
        "label": " Holofoil ",
        "displayOrder": 2,
        "numericValue": 1.5,
        "status": "active",
        "appliesWhen": [{ "dimensionId": "d2", "optionIds": ["o"] }],
    })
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

/// Catalog declares no group for this projection, so the runtime builds a
/// local one from its handler set: revision 1, no owned tables and no reset
/// strategy, whose reset clears nothing. That is a replay over the kept rows,
/// which this port runs as `replay-only`. The handler set is the dimensions
/// module's own, wrapped for the admin surface this port invalidates.
#[test]
fn the_runtime_builds_a_local_replay_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    let index = include_str!("../../../../../index.ts");
    assert!(!index.contains(PROJECTION));
    let groups = include_str!(
        "../../../../../../../infrastructure/bounded-context-runtime/projection-groups.ts"
    );
    assert!(groups.contains(
        "    .map((projection) => ({
      projectionName: projection.projectionName,
      projectionRevision: 1,
      sourceContextNames: [entry.contextName],
      ownedTables: [],
      requiredDuringBootstrap: false,
    }));"
    ));
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-dimension-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildDimensionProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-dimension-projection",
        surface: "dimensions",
      }),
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
        OPTION_ADDED_SQL,
        OPTION_REVISED_SQL,
        OPTIONS_REORDERED_SQL,
        OPTION_DEPRECATED_SQL,
        OPTION_REACTIVATED_SQL,
        ACTIVATED_SQL,
        DEPRECATED_SQL,
        ARCHIVED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 10);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.dimension-";"#));
    let texts = r#"          key,
          JSON.stringify(nameI18n),
          resolveLocalizedTextMap(nameI18n),
          JSON.stringify(descriptionI18n),
          resolveLocalizedTextMap(descriptionI18n),
"#;
    for binds in [
        format!(
            "          dimensionId,\n{texts}          valueKind ?? \"unordered\",\n          event.timing.recordedAt,\n          optionMatching ?? \"exact\",\n"
        ),
        format!(
            "          dimensionId,\n{texts}          valueKind ?? null,\n          event.timing.recordedAt,\n          optionMatching ?? null,\n"
        ),
    ] {
        assert_eq!(incumbent.matches(&binds).count(), 1, "{binds}");
    }
    let label = "          JSON.stringify(labelI18n),
          resolveLocalizedTextMap(labelI18n),
          displayOrder,
          numericValue,
          status,
";
    for binds in [
        format!(
            "          optionId,\n          dimensionId,\n          code,\n{label}          JSON.stringify(appliesWhen ?? []),\n"
        ),
        format!(
            "          dimensionId,\n          optionId,\n          code,\n{label}          appliesWhen == null ? null : JSON.stringify(appliesWhen),\n"
        ),
    ] {
        assert_eq!(incumbent.matches(&binds).count(), 1, "{binds}");
    }
    assert_eq!(
        incumbent
            .matches("const dimensionId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
            .count(),
        9
    );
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
            .matches("const labelI18n = coerceDimensionOptionLabel(label ?? labels);")
            .count(),
        2
    );
    for binds in [
        "for (let i = 0; i < optionIds.length; i++) {",
        "[dimensionId, optionIds[i], i],",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(incumbent.matches("[dimensionId, optionId],").count(), 2);
    assert_eq!(
        incumbent
            .matches("        dimensionId,\n        event.timing.recordedAt,\n      ]);")
            .count(),
        3
    );
}

#[test]
fn created_upserts_the_coerced_texts_and_defaults() {
    let statement = write(CREATED, payload());
    assert_eq!(statement.sql, CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("dim_1"));
    assert_eq!(v[1], s("finish"));
    assert_eq!(
        jsonb(&v[2]),
        json!({ "defaultLocale": "en", "values": { "en": "Card face" } })
    );
    assert_eq!(v[3], s("Card face"));
    assert_eq!(
        jsonb(&v[4]),
        json!({ "defaultLocale": "en", "values": { "en": "The face", "fr-CA": "Face" } })
    );
    assert_eq!(v[5], s("The face"));
    // `valueKind ?? "unordered"`, the time, `optionMatching ?? "exact"`.
    assert_eq!(v[6], s("unordered"));
    assert_eq!(v[7], s(AT));
    assert_eq!(v[8], s("exact"));
    assert_eq!(v.len(), 9);
    let mut data = with("valueKind", Some(Value::Null));
    data["optionMatching"] = json!("range");
    let v = write(CREATED, data).values;
    assert_eq!((v[6].clone(), v[8].clone()), (s("unordered"), s("range")));
    let v = write(CREATED, with("valueKind", Some(json!(3)))).values;
    assert_eq!(v[6], s("3"));
}

#[test]
fn revised_takes_its_id_from_the_stream_and_keeps_omitted_kinds() {
    let statement = write(REVISED, with("dimensionId", Some(json!("ignored"))));
    assert_eq!(statement.sql, REVISED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("dim_1"));
    assert_eq!(v[3], s("Card face"));
    // `?? null`: the update's COALESCE keeps the stored values.
    assert_eq!((v[6].clone(), v[8].clone()), (None, None));
    assert_eq!(v[7], s(AT));
    let mut data = with("valueKind", Some(json!("ordered")));
    data["optionMatching"] = json!("nearest");
    let v = write(REVISED, data).values;
    assert_eq!((v[6].clone(), v[8].clone()), (s("ordered"), s("nearest")));
}

#[test]
fn a_status_change_updates_by_stream_id() {
    for (kind, sql) in [
        (ACTIVATED, ACTIVATED_SQL),
        (DEPRECATED, DEPRECATED_SQL),
        (ARCHIVED, ARCHIVED_SQL),
    ] {
        assert_eq!(
            write(kind, json!({})),
            Statement {
                sql,
                values: vec![s("dim_1"), s(AT)]
            }
        );
    }
    for (kind, sql) in [
        (OPTION_DEPRECATED, OPTION_DEPRECATED_SQL),
        (OPTION_REACTIVATED, OPTION_REACTIVATED_SQL),
    ] {
        assert_eq!(
            write(kind, json!({ "optionId": "opt_1" })),
            Statement {
                sql,
                values: vec![s("dim_1"), s("opt_1")]
            }
        );
        assert_eq!(write(kind, json!({})).values[1], None);
        assert_eq!(write(kind, json!({ "optionId": 4 })).values[1], s("4"));
        assert_eq!(
            planned(kind, STREAM, json!({ "optionId": ["x"] })),
            Err(Stop::ArrayBind("optionId"))
        );
    }
}

#[test]
fn options_upsert_and_update_with_their_label_and_applicability() {
    let statement = write(OPTION_ADDED, option());
    assert_eq!(statement.sql, OPTION_ADDED_SQL);
    let v = &statement.values;
    assert_eq!((v[0].clone(), v[1].clone()), (s("opt_1"), s("dim_1")));
    assert_eq!(v[2], s("holo"));
    assert_eq!(
        jsonb(&v[3]),
        json!({ "defaultLocale": "en", "values": { "en": "Holofoil" } })
    );
    assert_eq!(v[4], s("Holofoil"));
    assert_eq!((v[5].clone(), v[6].clone()), (s("2"), s("1.5")));
    assert_eq!(v[7], s("active"));
    assert_eq!(
        jsonb(&v[8]),
        json!([{ "dimensionId": "d2", "optionIds": ["o"] }])
    );
    assert_eq!(v.len(), 9);
    // The update binds the dimension first.
    let statement = write(OPTION_REVISED, option());
    assert_eq!(statement.sql, OPTION_REVISED_SQL);
    assert_eq!(
        (statement.values[0].clone(), statement.values[1].clone()),
        (s("dim_1"), s("opt_1"))
    );
    assert_eq!(statement.values[8], v[8]);
    // An absent applicability adds as [] and leaves a revision's alone.
    for absent in [None, Some(Value::Null)] {
        let mut data = option();
        match &absent {
            Some(value) => data["appliesWhen"] = value.clone(),
            None => {
                data.as_object_mut().unwrap().remove("appliesWhen");
            }
        }
        assert_eq!(write(OPTION_ADDED, data.clone()).values[8], s("[]"));
        assert_eq!(write(OPTION_REVISED, data).values[8], None);
    }
    // Any other value is its JSON, even a string or number.
    let mut data = option();
    data["appliesWhen"] = json!("x");
    assert_eq!(write(OPTION_ADDED, data.clone()).values[8], s(r#""x""#));
    assert_eq!(write(OPTION_REVISED, data).values[8], s(r#""x""#));
    // Undefined scalars bind NULL, which the order column refuses.
    let v = write(OPTION_ADDED, json!({})).values;
    assert_eq!(v[0], None);
    assert_eq!(v[5], None);
    assert_eq!(v[6], None);
    assert_eq!(
        (jsonb(&v[3]), v[4].clone()),
        (json!({ "defaultLocale": "en", "values": {} }), s(""))
    );
}

#[test]
fn an_option_label_falls_back_to_its_labels_array() {
    let label = |data: Value| write(OPTION_ADDED, data).values[3].clone();
    let labels = json!([
        { "locale": "en", "value": " Foil " },
        { "locale": "fr-ca", "value": "Brillant" },
        { "locale": "en", "value": "Holo" },
        { "locale": "de" },
        "x",
        { "locale": 1, "value": "y" },
    ]);
    let expected =
        json!({ "defaultLocale": "en", "values": { "en": "Holo", "fr-CA": "Brillant" } });
    assert_eq!(jsonb(&label(json!({ "labels": labels }))), expected);
    // `label ?? labels`: null falls back, anything else is the label.
    assert_eq!(
        jsonb(&label(json!({ "label": null, "labels": labels }))),
        expected
    );
    assert_eq!(
        jsonb(&label(json!({ "label": "Plain", "labels": labels }))),
        json!({ "defaultLocale": "en", "values": { "en": "Plain" } })
    );
    // A label array is also read as entries.
    assert_eq!(jsonb(&label(json!({ "label": labels }))), expected);
    assert_eq!(
        jsonb(&label(
            json!({ "label": { "values": { "en": "Map" } }, "labels": labels })
        )),
        json!({ "defaultLocale": "en", "values": { "en": "Map" } })
    );
    assert_eq!(
        text::coerce_option_label(Some(&json!([{ "locale": "english", "value": "x" }]))),
        Err(Stop::Poison)
    );
    assert_eq!(
        text::coerce_option_label(Some(&json!([{ "locale": "fr-é", "value": "x" }]))),
        Err(Stop::ForeignLocale)
    );
}

#[test]
fn a_reorder_writes_each_index_in_order() {
    let statements = writes(
        OPTIONS_REORDERED,
        json!({ "optionIds": ["b", "a", 7, null] }),
    );
    let expected: Vec<Statement> = [s("b"), s("a"), s("7"), None]
        .into_iter()
        .enumerate()
        .map(|(i, id)| Statement {
            sql: OPTIONS_REORDERED_SQL,
            values: vec![s("dim_1"), id, s(&i.to_string())],
        })
        .collect();
    assert_eq!(statements, expected);
    // An empty list, a number, a boolean or an object without a length
    // writes nothing; the patch is still recorded.
    for ids in [json!([]), json!(3), json!(true), json!({ "0": "a" })] {
        assert_eq!(
            writes(OPTIONS_REORDERED, json!({ "optionIds": ids })),
            vec![]
        );
    }
    // A string indexes its UTF-16 code units.
    let ids: Vec<Option<String>> = writes(OPTIONS_REORDERED, json!({ "optionIds": "aé🎴" }))
        .into_iter()
        .map(|w| w.values[1].clone())
        .collect();
    assert_eq!(ids, vec![s("a"), s("é"), s("\u{FFFD}"), s("\u{FFFD}")]);
    // A missing or null list throws reading its length.
    for data in [json!({}), json!({ "optionIds": null })] {
        assert_eq!(planned(OPTIONS_REORDERED, STREAM, data), Err(Stop::Poison));
    }
    assert_eq!(
        planned(
            OPTIONS_REORDERED,
            STREAM,
            json!({ "optionIds": { "length": 1 } })
        ),
        Err(Stop::ObjectBind("optionIds"))
    );
    assert_eq!(
        planned(OPTIONS_REORDERED, STREAM, json!({ "optionIds": [["a"]] })),
        Err(Stop::ArrayBind("optionIds"))
    );
}

#[test]
fn absent_texts_and_scalars_bind_as_the_incumbent_sends_them() {
    let mut data = with("name", None);
    data["description"] = Value::Null;
    data["key"] = json!(7);
    let v = write(CREATED, data).values;
    let empty = json!({ "defaultLocale": "en", "values": {} });
    assert_eq!((jsonb(&v[2]), v[3].clone()), (empty.clone(), s("")));
    assert_eq!((jsonb(&v[4]), v[5].clone()), (empty, s("")));
    assert_eq!(v[1], s("7"));
    // A missing dimension id binds NULL, which PostgreSQL refuses.
    assert_eq!(write(CREATED, with("dimensionId", None)).values[0], None);
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A stream without the dimension prefix throws in every handler but
    // created, even beside a member this port stalls on.
    for kind in EVENT_TYPES.into_iter().filter(|k| *k != CREATED) {
        let mut data = with("optionId", Some(json!(["x"])));
        data["optionIds"] = json!({ "length": 1 });
        data["key"] = json!(["x"]);
        assert_eq!(
            planned(kind, "catalog.dimensions-dim_1", data),
            Err(Stop::Poison),
            "{kind}"
        );
    }
    assert!(planned(CREATED, "catalog.dimensions-dim_1", payload()).is_ok());
    // A localized key normalizeLocaleCode throws on, even beside a stall.
    let mut data = with(
        "name",
        Some(json!({ "values": { "english": "Face", "é": "x" } })),
    );
    data["key"] = json!({ "a": 1 });
    assert_eq!(planned(CREATED, STREAM, data), Err(Stop::Poison));
    // Across the two maps, in either order.
    let foreign = json!({ "values": { "en": "Face", "fr-é": "x" } });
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
    // An option's label throws before its id or code binds.
    for kind in [OPTION_ADDED, OPTION_REVISED] {
        let mut data = option();
        data["label"] = throws.clone();
        data["optionId"] = json!(["x"]);
        data["code"] = json!({ "a": 1 });
        assert_eq!(planned(kind, STREAM, data), Err(Stop::Poison));
    }
}

#[test]
fn shapes_this_port_does_not_build_stall() {
    assert_eq!(planned(CREATED, STREAM, json!("text")), Err(Stop::Data));
    assert_eq!(planned(ACTIVATED, STREAM, json!([1])), Err(Stop::Data));
    assert_eq!(
        planned(CREATED, STREAM, with("key", Some(json!(["a"])))),
        Err(Stop::ArrayBind("key"))
    );
    assert_eq!(
        planned(REVISED, STREAM, with("valueKind", Some(json!({ "a": 1 })))),
        Err(Stop::ObjectBind("valueKind"))
    );
    assert_eq!(
        planned(CREATED, STREAM, with("dimensionId", Some(json!(["a"])))),
        Err(Stop::ArrayBind("dimensionId"))
    );
    let mut data = option();
    data["numericValue"] = json!([1]);
    assert_eq!(
        planned(OPTION_ADDED, STREAM, data),
        Err(Stop::ArrayBind("numericValue"))
    );
    let mut data = option();
    data["label"] = json!({ "values": { "ß-x": "a" } });
    assert_eq!(
        planned(OPTION_REVISED, STREAM, data),
        Err(Stop::ForeignLocale)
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
        planned("catalog.dimension.viewed", STREAM, json!(1)),
        Ok(None)
    );
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(ACTIVATED, STREAM, json!({})));
    assert_eq!(key, format!("dimensions:{STREAM}"));
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": "catalog-dimension-projection",
            "topics": ["catalog:admin:dimensions"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": format!("dimensions:{STREAM}"),
                "value": { "surface": "dimensions", "id": STREAM, "eventType": ACTIVATED },
            }],
        })
    );
    let (key, _) = invalidation(&fact(CREATED, "", json!({})));
    assert_eq!(key, format!("dimensions:{CREATED}"));
    let wrapper =
        include_str!("../../../../../support/projection-support/realtime-invalidation.ts");
    for line in [
        "const id = event.streamId || eventType;",
        "const topics = [catalogRealtimeTopics.adminSurface(input.surface)];",
        "patchKey: `${input.surface}:${id}`,",
        "recordedAt: event.timing.recordedAt,",
        "topicPolicyManifest: catalogRealtimeTopicPolicyManifest,",
        "sourceGlobalPosition: event.globalPosition,",
    ] {
        assert_eq!(wrapper.matches(line).count(), 1, "{line}");
    }
    let patches = include_str!("../../../../../support/realtime-support/projection-patches.ts");
    for line in [
        r#"kind: "projection.patch","#,
        r#"context: "catalog","#,
        r#"op: "summary","#,
        r#"entity: "catalog.adminProjection","#,
        "id: `${input.surface}:${input.id}`,",
    ] {
        assert_eq!(patches.matches(line).count(), 1, "{line}");
    }
}

/// The policy is Catalog's manifest: its surfaces, in its order.
#[test]
fn the_topic_policy_is_catalogs_manifest() {
    let topics = include_str!("../../../../../support/realtime-support/topics.ts");
    let listed = format!(
        "export const catalogAdminRealtimeSurfaces = [\n{}] as const;",
        ADMIN_SURFACES
            .iter()
            .map(|s| format!("  \"{s}\",\n"))
            .collect::<String>()
    );
    assert!(topics.contains(&listed), "{listed}");
    assert!(topics.contains(
        "adminSurface: (surface: CatalogAdminRealtimeSurface) => `catalog:admin:${surface}`,"
    ));
    assert!(catalog_topic(&admin_topic()));
    for surface in ADMIN_SURFACES {
        assert!(catalog_topic(&format!("catalog:admin:{surface}")));
    }
    for topic in [
        "catalog:admin:other",
        "catalog:admin",
        "catalog:admin:dimensions:x",
        "catalog:public:dimensions",
        "item:dim_1",
        "public:market",
    ] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}
