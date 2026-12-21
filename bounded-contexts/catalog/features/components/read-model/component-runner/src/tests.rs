use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.component-cmp_1";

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
        "componentId": "cmp_1",
        "key": "card-face",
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

/// Catalog declares no group for this projection, so the runtime builds a
/// local one from its handler set: revision 1, no owned tables and no reset
/// strategy, whose reset clears nothing. That is a replay over the kept rows,
/// which this port runs as `replay-only`. The handler set is the components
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
      projectionName: "catalog-component-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildComponentProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-component-projection",
        surface: "components",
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
        FIELD_RULE_ADDED_SQL,
        FIELD_RULE_REMOVED_SQL,
        DIMENSION_RULE_ADDED_SQL,
        DIMENSION_RULE_REMOVED_SQL,
        RULES_CONFIGURED_SQL,
        REVISED_SQL,
        ACTIVATED_SQL,
        DEPRECATED_SQL,
        ARCHIVED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 10);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.component-";"#));
    let texts = r#"          componentId,
          key,
          JSON.stringify(nameI18n),
          resolveLocalizedTextMap(nameI18n),
          JSON.stringify(descriptionI18n),
          resolveLocalizedTextMap(descriptionI18n),
"#;
    assert_eq!(incumbent.matches(texts).count(), 3);
    assert_eq!(
        incumbent
            .matches(&format!("{texts}          event.timing.recordedAt,\n"))
            .count(),
        2
    );
    assert_eq!(
        incumbent
            .matches(&format!(
                "{texts}          JSON.stringify(fieldRules),\n          JSON.stringify(dimensionRules),\n          event.timing.recordedAt,\n"
            ))
            .count(),
        1
    );
    assert_eq!(
        incumbent
            .matches("const componentId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
            .count(),
        9
    );
    assert_eq!(
        incumbent
            .matches(
                "const nameI18n = coerceLocalizedTextMap(name);\n      const descriptionI18n = coerceLocalizedTextMap(description ?? \"\");"
            )
            .count(),
        3
    );
    for binds in [
        "[componentId, JSON.stringify([{ fieldId, required }]), event.timing.recordedAt],",
        "[componentId, fieldId, event.timing.recordedAt],",
        "const rule = event.data;",
        "[componentId, JSON.stringify([rule]), event.timing.recordedAt],",
        "[componentId, dimensionId, event.timing.recordedAt],",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(
        incumbent
            .matches("        componentId,\n        event.timing.recordedAt,\n      ]);")
            .count(),
        3
    );
}

#[test]
fn created_upserts_the_coerced_texts_and_binds() {
    let statement = write(CREATED, payload());
    assert_eq!(statement.sql, CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("cmp_1"));
    assert_eq!(v[1], s("card-face"));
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
    assert_eq!(v[6], s(AT));
    assert_eq!(v.len(), 7);
}

#[test]
fn revised_and_configured_take_their_id_from_the_stream() {
    let statement = write(REVISED, with("componentId", Some(json!("ignored"))));
    assert_eq!(statement.sql, REVISED_SQL);
    assert_eq!(statement.values[0], s("cmp_1"));
    assert_eq!(statement.values.len(), 7);
    let mut data = with("componentId", Some(json!("ignored")));
    data["fieldRules"] = json!([{ "fieldId": "fld_1", "required": true }]);
    let statement = write(RULES_CONFIGURED, data);
    assert_eq!(statement.sql, RULES_CONFIGURED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("cmp_1"));
    assert_eq!(v[3], s("Card face"));
    assert_eq!(
        jsonb(&v[6]),
        json!([{ "fieldId": "fld_1", "required": true }])
    );
    // An undefined rule list binds NULL, which the column refuses.
    assert_eq!(v[7], None);
    assert_eq!(v[8], s(AT));
    assert_eq!(v.len(), 9);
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
                values: vec![s("cmp_1"), s(AT)]
            }
        );
    }
}

#[test]
fn rules_add_as_one_member_arrays_and_remove_by_text() {
    let added = |data: Value| write(FIELD_RULE_ADDED, data);
    assert_eq!(
        added(json!({ "fieldId": "fld_1", "required": false, "extra": 1 })),
        Statement {
            sql: FIELD_RULE_ADDED_SQL,
            values: vec![
                s("cmp_1"),
                s(r#"[{"fieldId":"fld_1","required":false}]"#),
                s(AT)
            ]
        }
    );
    // Undefined members are left out; null is kept.
    assert_eq!(added(json!({})).values[1], s("[{}]"));
    assert_eq!(
        jsonb(&added(json!({ "fieldId": null, "required": [1] })).values[1]),
        json!([{ "fieldId": null, "required": [1] }])
    );
    // A dimension rule is the whole payload.
    let rule = json!({ "dimensionId": "dim_1", "allowedOptionIds": ["o1"], "n": 1.5 });
    let statement = write(DIMENSION_RULE_ADDED, rule.clone());
    assert_eq!(statement.sql, DIMENSION_RULE_ADDED_SQL);
    assert_eq!(jsonb(&statement.values[1]), json!([rule]));
    for (kind, sql, member) in [
        (FIELD_RULE_REMOVED, FIELD_RULE_REMOVED_SQL, "fieldId"),
        (
            DIMENSION_RULE_REMOVED,
            DIMENSION_RULE_REMOVED_SQL,
            "dimensionId",
        ),
    ] {
        assert_eq!(
            write(kind, json!({ member: "x" })),
            Statement {
                sql,
                values: vec![s("cmp_1"), s("x"), s(AT)]
            }
        );
        assert_eq!(write(kind, json!({ member: 7 })).values[1], s("7"));
        assert_eq!(write(kind, json!({})).values[1], None);
        assert_eq!(
            planned(kind, STREAM, json!({ member: ["x"] })),
            Err(Stop::ArrayBind(member))
        );
        assert_eq!(
            planned(kind, STREAM, json!({ member: { "a": 1 } })),
            Err(Stop::ObjectBind(member))
        );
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
    // A missing component id binds NULL, which PostgreSQL refuses.
    assert_eq!(write(CREATED, with("componentId", None)).values[0], None);
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A stream without the component prefix throws in every handler but
    // created, even beside a member this port stalls on.
    for kind in EVENT_TYPES.into_iter().filter(|k| *k != CREATED) {
        let mut data = with("fieldId", Some(json!(["x"])));
        data["dimensionId"] = json!(["x"]);
        assert_eq!(
            planned(kind, "catalog.components-cmp_1", data),
            Err(Stop::Poison),
            "{kind}"
        );
    }
    assert!(planned(CREATED, "catalog.components-cmp_1", payload()).is_ok());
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
    for kind in [CREATED, REVISED, RULES_CONFIGURED] {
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
        planned(
            RULES_CONFIGURED,
            STREAM,
            with("key", Some(json!({ "a": 1 })))
        ),
        Err(Stop::ObjectBind("key"))
    );
    assert_eq!(
        planned(CREATED, STREAM, with("componentId", Some(json!(["a"])))),
        Err(Stop::ArrayBind("componentId"))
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
        planned("catalog.component.viewed", STREAM, json!(1)),
        Ok(None)
    );
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(ACTIVATED, STREAM, json!({})));
    assert_eq!(key, format!("components:{STREAM}"));
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": "catalog-component-projection",
            "topics": ["catalog:admin:components"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": format!("components:{STREAM}"),
                "value": { "surface": "components", "id": STREAM, "eventType": ACTIVATED },
            }],
        })
    );
    let (key, _) = invalidation(&fact(CREATED, "", json!({})));
    assert_eq!(key, format!("components:{CREATED}"));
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
        "catalog:admin:components:x",
        "catalog:public:components",
        "item:cmp_1",
        "public:market",
    ] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}
