use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.blueprint-bp_1";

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
        "blueprintId": "bp_1",
        "key": "single-card",
        "name": "Single card",
        "description": { "defaultLocale": "en", "values": { "en": " One card ", "fr-ca": "Carte" } },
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

/// Catalog declares a replay-only group over the one table, with no revision
/// of its own; its handler set is the blueprints module's own, wrapped for
/// the admin surface this port invalidates.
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
      projectionName: "catalog-blueprint-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildBlueprintProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-blueprint-projection",
        surface: "blueprints",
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
        COMPONENT_ATTACHED_SQL,
        COMPONENT_DETACHED_SQL,
        FIELDS_SET_SQL,
        DIMENSIONS_SET_SQL,
        RESOLUTION_RULES_SET_SQL,
        PUBLISHED_SQL,
        DEPRECATED_SQL,
        ARCHIVED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 10);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.blueprint-";"#));
    let created = r#"        [
          blueprintId,
          key,
          JSON.stringify(nameI18n),
          resolveLocalizedTextMap(nameI18n),
          JSON.stringify(descriptionI18n),
          resolveLocalizedTextMap(descriptionI18n),
          event.timing.recordedAt,
        ],"#;
    assert_eq!(incumbent.matches(created).count(), 2);
    assert_eq!(
        incumbent
            .matches("const blueprintId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
            .count(),
        9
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
    for binds in [
        "[blueprintId, JSON.stringify([componentId]), event.timing.recordedAt],",
        "[blueprintId, componentId, event.timing.recordedAt],",
        "        blueprintId,\n        JSON.stringify(fieldRules),\n        event.timing.recordedAt,\n      ]);",
        "        blueprintId,\n        JSON.stringify(dimensionRules),\n        event.timing.recordedAt,\n      ]);",
        "[blueprintId, JSON.stringify(canonicalDimensionOrder), event.timing.recordedAt],",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(
        incumbent
            .matches("        blueprintId,\n        event.timing.recordedAt,\n      ]);")
            .count(),
        3
    );
}

#[test]
fn created_upserts_the_coerced_texts_and_binds() {
    let statement = write(CREATED, payload());
    assert_eq!(statement.sql, CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("bp_1"));
    assert_eq!(v[1], s("single-card"));
    assert_eq!(
        jsonb(&v[2]),
        json!({ "defaultLocale": "en", "values": { "en": "Single card" } })
    );
    assert_eq!(v[3], s("Single card"));
    assert_eq!(
        jsonb(&v[4]),
        json!({ "defaultLocale": "en", "values": { "en": "One card", "fr-CA": "Carte" } })
    );
    assert_eq!(v[5], s("One card"));
    assert_eq!(v[6], s(AT));
    assert_eq!(v.len(), 7);
}

#[test]
fn revised_takes_its_id_from_the_stream() {
    let statement = write(REVISED, with("blueprintId", Some(json!("ignored"))));
    assert_eq!(statement.sql, REVISED_SQL);
    assert_eq!(statement.values[0], s("bp_1"));
    assert_eq!(statement.values.len(), 7);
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
                values: vec![s("bp_1"), s(AT)]
            }
        );
    }
}

#[test]
fn components_attach_as_a_one_member_array_and_detach_as_text() {
    let attach = |id: Option<Value>| {
        let mut data = json!({});
        if let Some(id) = id {
            data["componentId"] = id;
        }
        write(COMPONENT_ATTACHED, data)
    };
    assert_eq!(
        attach(Some(json!("cmp_1"))),
        Statement {
            sql: COMPONENT_ATTACHED_SQL,
            values: vec![s("bp_1"), s(r#"["cmp_1"]"#), s(AT)]
        }
    );
    // An undefined member stringifies as null; any other value as itself.
    assert_eq!(attach(None).values[1], s("[null]"));
    assert_eq!(attach(Some(Value::Null)).values[1], s("[null]"));
    assert_eq!(attach(Some(json!(7))).values[1], s("[7]"));
    assert_eq!(
        jsonb(&attach(Some(json!({ "b": 1, "a": [2] }))).values[1]),
        json!([{ "a": [2], "b": 1 }])
    );
    let detach = |id: Value| planned(COMPONENT_DETACHED, STREAM, json!({ "componentId": id }));
    assert_eq!(
        detach(json!("cmp_1")),
        Ok(Some(Statement {
            sql: COMPONENT_DETACHED_SQL,
            values: vec![s("bp_1"), s("cmp_1"), s(AT)]
        }))
    );
    assert_eq!(detach(json!(7)).unwrap().unwrap().values[1], s("7"));
    assert_eq!(detach(Value::Null).unwrap().unwrap().values[1], None);
    assert_eq!(
        write(COMPONENT_DETACHED, json!({})).values[1],
        None,
        "an undefined id binds NULL, which keeps no member on either side"
    );
}

#[test]
fn rule_sets_bind_their_json_text() {
    for (kind, sql, member) in [
        (FIELDS_SET, FIELDS_SET_SQL, "fieldRules"),
        (DIMENSIONS_SET, DIMENSIONS_SET_SQL, "dimensionRules"),
        (
            RESOLUTION_RULES_SET,
            RESOLUTION_RULES_SET_SQL,
            "canonicalDimensionOrder",
        ),
    ] {
        let rules = json!([{ "id": "x", "n": 1.5 }]);
        let statement = write(kind, json!({ member: rules }));
        assert_eq!(statement.sql, sql);
        assert_eq!(statement.values[0], s("bp_1"));
        assert_eq!(jsonb(&statement.values[1]), rules);
        assert_eq!(statement.values[2], s(AT));
        // Undefined binds NULL, which the NOT NULL column refuses on both
        // sides; null is the jsonb null.
        assert_eq!(write(kind, json!({})).values[1], None);
        assert_eq!(write(kind, json!({ member: null })).values[1], s("null"));
    }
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
    // A missing blueprint id binds NULL, which PostgreSQL refuses.
    assert_eq!(write(CREATED, with("blueprintId", None)).values[0], None);
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A stream without the blueprint prefix throws in every handler but
    // created, even beside a member this port stalls on.
    for kind in EVENT_TYPES.into_iter().filter(|k| *k != CREATED) {
        assert_eq!(
            planned(
                kind,
                "catalog.blueprints-bp_1",
                with("componentId", Some(json!(["x"])))
            ),
            Err(Stop::Poison),
            "{kind}"
        );
    }
    assert!(planned(CREATED, "catalog.blueprints-bp_1", payload()).is_ok());
    // A localized key normalizeLocaleCode throws on, even beside a stall.
    let mut data = with(
        "name",
        Some(json!({ "values": { "english": "Single", "é": "x" } })),
    );
    data["key"] = json!({ "a": 1 });
    assert_eq!(planned(CREATED, STREAM, data), Err(Stop::Poison));
    // Across the two maps, in either order.
    let foreign = json!({ "values": { "en": "Single", "fr-é": "x" } });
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
        planned(REVISED, STREAM, with("key", Some(json!({ "a": 1 })))),
        Err(Stop::ObjectBind("key"))
    );
    assert_eq!(
        planned(CREATED, STREAM, with("blueprintId", Some(json!(["a"])))),
        Err(Stop::ArrayBind("blueprintId"))
    );
    assert_eq!(
        planned(COMPONENT_DETACHED, STREAM, json!({ "componentId": ["a"] })),
        Err(Stop::ArrayBind("componentId"))
    );
    assert_eq!(
        planned(
            COMPONENT_DETACHED,
            STREAM,
            json!({ "componentId": { "a": 1 } })
        ),
        Err(Stop::ObjectBind("componentId"))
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
        planned("catalog.blueprint.viewed", STREAM, json!(1)),
        Ok(None)
    );
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(PUBLISHED, STREAM, json!({})));
    assert_eq!(key, format!("blueprints:{STREAM}"));
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": "catalog-blueprint-projection",
            "topics": ["catalog:admin:blueprints"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": format!("blueprints:{STREAM}"),
                "value": { "surface": "blueprints", "id": STREAM, "eventType": PUBLISHED },
            }],
        })
    );
    let (key, _) = invalidation(&fact(CREATED, "", json!({})));
    assert_eq!(key, format!("blueprints:{CREATED}"));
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
        "catalog:admin:blueprints:x",
        "catalog:public:blueprints",
        "item:bp_1",
        "public:market",
    ] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}
