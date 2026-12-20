use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.field-fld_1";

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
        "fieldId": "fld_1",
        "key": "rarity",
        "name": "Rarity",
        "description": { "defaultLocale": "en", "values": { "en": " How rare ", "fr-ca": "Rareté" } },
        "valueType": "string",
        "behavior": { "filterable": true, "searchable": false, "sortable": true },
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
/// of its own; its handler set is the fields module's own, wrapped for the
/// admin surface this port invalidates.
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
      projectionName: "catalog-field-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildFieldProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-field-projection",
        surface: "fields",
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
        CONFIGURED_SQL,
        ACTIVATED_SQL,
        DEPRECATED_SQL,
        ARCHIVED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 5);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.field-";"#));
    let field_binds = r#"        [
          fieldId,
          key,
          JSON.stringify(nameI18n),
          resolveLocalizedTextMap(nameI18n),
          JSON.stringify(descriptionI18n),
          resolveLocalizedTextMap(descriptionI18n),
          valueType,
          behavior.filterable,
          behavior.searchable,
          behavior.sortable,
          event.timing.recordedAt,
        ],"#;
    assert_eq!(incumbent.matches(field_binds).count(), 2);
    assert_eq!(
        incumbent
            .matches("const fieldId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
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
            .matches("        fieldId,\n        event.timing.recordedAt,\n      ]);")
            .count(),
        3
    );
}

#[test]
fn created_upserts_the_coerced_texts_and_binds() {
    let statement = write(CREATED, payload());
    assert_eq!(statement.sql, CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("fld_1"));
    assert_eq!(v[1], s("rarity"));
    assert_eq!(
        jsonb(&v[2]),
        json!({ "defaultLocale": "en", "values": { "en": "Rarity" } })
    );
    assert_eq!(v[3], s("Rarity"));
    assert_eq!(
        jsonb(&v[4]),
        json!({ "defaultLocale": "en", "values": { "en": "How rare", "fr-CA": "Rareté" } })
    );
    assert_eq!(v[5], s("How rare"));
    assert_eq!(v[6], s("string"));
    assert_eq!(v[7..10], [s("true"), s("false"), s("true")]);
    assert_eq!(v[10], s(AT));
}

#[test]
fn configured_takes_its_id_from_the_stream() {
    let statement = write(CONFIGURED, with("fieldId", Some(json!("ignored"))));
    assert_eq!(statement.sql, CONFIGURED_SQL);
    assert_eq!(statement.values[0], s("fld_1"));
    assert_eq!(statement.values.len(), 11);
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
                values: vec![s("fld_1"), s(AT)]
            }
        );
    }
}

#[test]
fn absent_texts_and_scalars_bind_as_the_incumbent_sends_them() {
    let mut data = with("name", None);
    data["description"] = Value::Null;
    data["key"] = json!(7);
    data["valueType"] = json!(0.1);
    data["behavior"] = json!({ "filterable": 1, "searchable": null });
    let v = write(CREATED, data).values;
    let empty = json!({ "defaultLocale": "en", "values": {} });
    assert_eq!((jsonb(&v[2]), v[3].clone()), (empty.clone(), s("")));
    assert_eq!((jsonb(&v[4]), v[5].clone()), (empty, s("")));
    assert_eq!((v[1].clone(), v[6].clone()), (s("7"), s("0.1")));
    assert_eq!(v[7..10], [s("1"), None, None]);
    // A behavior that is not an object has no flags: NULL, which PostgreSQL
    // refuses on both sides.
    for behavior in [json!("on"), json!(3), json!([true])] {
        let v = write(CREATED, with("behavior", Some(behavior))).values;
        assert_eq!(v[7..10], [None, None, None]);
    }
    // A missing field id binds NULL, which PostgreSQL also refuses.
    assert_eq!(write(CREATED, with("fieldId", None)).values[0], None);
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A nullish behavior throws, even beside a member this port stalls on.
    for behavior in [None, Some(Value::Null)] {
        let mut data = with("behavior", behavior.clone());
        data["fieldId"] = json!(["x"]);
        assert_eq!(planned(CREATED, STREAM, data), Err(Stop::Poison));
        assert_eq!(
            planned(CONFIGURED, STREAM, with("behavior", behavior)),
            Err(Stop::Poison)
        );
    }
    // A stream without the field prefix throws in every handler but created.
    for kind in [CONFIGURED, ACTIVATED, DEPRECATED, ARCHIVED] {
        assert_eq!(
            planned(kind, "catalog.fields-fld_1", payload()),
            Err(Stop::Poison)
        );
    }
    assert!(planned(CREATED, "catalog.fields-fld_1", payload()).is_ok());
    // A localized key normalizeLocaleCode throws on, even beside a stall.
    let mut data = with(
        "name",
        Some(json!({ "values": { "english": "Rarity", "é": "x" } })),
    );
    data["key"] = json!({ "a": 1 });
    assert_eq!(planned(CREATED, STREAM, data), Err(Stop::Poison));
    // Across the two maps, in either order: a foreign locale this port stalls
    // on in one map does not hide the other map's throw.
    let foreign = json!({ "values": { "en": "Rarity", "fr-é": "x" } });
    let throws = json!({ "values": { "english": "x" } });
    for kind in [CREATED, CONFIGURED] {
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
    assert_eq!(planned(ACTIVATED, STREAM, json!([1])), Err(Stop::Data));
    assert_eq!(
        planned(CREATED, STREAM, with("key", Some(json!(["a"])))),
        Err(Stop::ArrayBind("key"))
    );
    assert_eq!(
        planned(CREATED, STREAM, with("valueType", Some(json!({ "a": 1 })))),
        Err(Stop::ObjectBind("valueType"))
    );
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("behavior", Some(json!({ "sortable": [] })))
        ),
        Err(Stop::ArrayBind("behavior.sortable"))
    );
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("name", Some(json!({ "values": { "ß-x": "a" } })))
        ),
        Err(Stop::ForeignLocale)
    );
    assert_eq!(planned("catalog.field.viewed", STREAM, json!(1)), Ok(None));
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(ACTIVATED, STREAM, json!({})));
    assert_eq!(key, format!("fields:{STREAM}"));
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": "catalog-field-projection",
            "topics": ["catalog:admin:fields"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": format!("fields:{STREAM}"),
                "value": { "surface": "fields", "id": STREAM, "eventType": ACTIVATED },
            }],
        })
    );
    let (key, _) = invalidation(&fact(CREATED, "", json!({})));
    assert_eq!(key, format!("fields:{CREATED}"));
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
        "catalog:admin:fields:x",
        "catalog:public:fields",
        "item:fld_1",
        "public:market",
    ] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}
