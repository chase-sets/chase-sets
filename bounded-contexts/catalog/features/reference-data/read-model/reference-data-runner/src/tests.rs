use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const TYPE_STREAM: &str = "catalog.reference-type-rt_1";
const RECORD_STREAM: &str = "catalog.reference-record-rr_1";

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

fn type_payload() -> Value {
    json!({
        "referenceTypeId": "rt_1",
        "key": "set",
        "name": "Set",
        "description": { "defaultLocale": "en", "values": { "en": " A set ", "fr-ca": "Un set" } },
        "attributeKeys": ["code", { "k": 1 }],
    })
}

fn record_payload() -> Value {
    json!({
        "referenceRecordId": "rr_1",
        "typeKey": "set",
        "key": "base",
        "name": "Base",
        "attributes": { "code": "BS", "n": [1, 2.5] },
        "relationships": [{ "type": "game", "key": "mtg" }],
    })
}

fn with(mut data: Value, name: &str, value: Option<Value>) -> Value {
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

fn write(kind: &str, stream: &str, data: Value) -> Statement {
    match planned(kind, stream, data) {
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
/// which this port runs as `replay-only`. The handler set merges the two
/// families' handlers, each wrapped for its own admin surface.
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
    assert_eq!(
        runtime
            .matches(r#"projectionName: "catalog-reference-data-projection""#)
            .count(),
        3
    );
    for (family, surface) in [("type", TYPE_SURFACE), ("record", RECORD_SURFACE)] {
        let mut wrapped =
            String::from("        ...withCatalogAdminRealtimeInvalidation(\n          {\n");
        for action in ["created", "revised", "published", "deprecated", "archived"] {
            wrapped.push_str(&format!(
                "            \"catalog.reference-{family}.{action}\": projectionHandlers[\"catalog.reference-{family}.{action}\"],\n"
            ));
        }
        wrapped.push_str(&format!(
            "          }},\n          deps.db,\n          {{ projectionName: \"catalog-reference-data-projection\", surface: \"{surface}\" }},\n        ),\n"
        ));
        assert_eq!(runtime.matches(&wrapped).count(), 1, "{wrapped}");
    }
}

/// The statements are the incumbent's text, with their binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        TYPE_CREATED_SQL,
        TYPE_REVISED_SQL,
        RECORD_CREATED_SQL,
        RECORD_REVISED_SQL,
        TYPE_STATUS_SQL,
        RECORD_STATUS_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 6);
    assert!(
        incumbent.contains(r#"const REFERENCE_TYPE_STREAM_PREFIX = "catalog.reference-type-";"#)
    );
    assert!(
        incumbent
            .contains(r#"const REFERENCE_RECORD_STREAM_PREFIX = "catalog.reference-record-";"#)
    );
    let texts = "          JSON.stringify(nameI18n),
          resolveLocalizedTextMap(nameI18n),
          JSON.stringify(descriptionI18n),
          resolveLocalizedTextMap(descriptionI18n),
";
    for (id, count) in [("referenceTypeId", 2), ("referenceRecordId", 2)] {
        let tail = if id == "referenceTypeId" {
            "          key,\n".to_owned()
                + texts
                + "          JSON.stringify(Array.isArray(attributeKeys) ? attributeKeys : []),\n          event.timing.recordedAt,\n"
        } else {
            "          typeKey,\n          key,\n".to_owned()
                + texts
                + "          JSON.stringify(isRecord(attributes) ? attributes : {}),\n          JSON.stringify(Array.isArray(relationships) ? relationships : []),\n          event.timing.recordedAt,\n"
        };
        assert_eq!(
            incumbent
                .matches(&format!("          {id},\n{tail}"))
                .count(),
            count,
            "{id}"
        );
    }
    assert_eq!(
        incumbent
            .matches("const referenceTypeId = extractIdFromStreamId(event.streamId, REFERENCE_TYPE_STREAM_PREFIX);")
            .count(),
        1
    );
    assert_eq!(
        incumbent
            .matches("const referenceRecordId = extractIdFromStreamId(event.streamId, REFERENCE_RECORD_STREAM_PREFIX);")
            .count(),
        1
    );
    for (family, prefix) in [
        ("Type", "REFERENCE_TYPE_STREAM_PREFIX"),
        ("Record", "REFERENCE_RECORD_STREAM_PREFIX"),
    ] {
        for status in ["active", "deprecated", "archived"] {
            let call = format!(
                "      await setReference{family}Status(\n        db,\n        extractIdFromStreamId(event.streamId, {prefix}),\n        \"{status}\",\n        event.timing.recordedAt,\n      );"
            );
            assert_eq!(incumbent.matches(&call).count(), 1, "{call}");
        }
    }
    assert_eq!(
        incumbent
            .matches(
                "const nameI18n = coerceLocalizedTextMap(name);\n      const descriptionI18n = coerceLocalizedTextMap(description ?? \"\");"
            )
            .count(),
        4
    );
    assert!(incumbent.contains(
        r#"return typeof value === "object" && value !== null && !Array.isArray(value);"#
    ));
}

#[test]
fn a_type_upserts_and_updates_its_texts_and_attribute_keys() {
    let statement = write(TYPE_CREATED, TYPE_STREAM, type_payload());
    assert_eq!(statement.sql, TYPE_CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("rt_1"));
    assert_eq!(v[1], s("set"));
    assert_eq!(
        jsonb(&v[2]),
        json!({ "defaultLocale": "en", "values": { "en": "Set" } })
    );
    assert_eq!(v[3], s("Set"));
    assert_eq!(
        jsonb(&v[4]),
        json!({ "defaultLocale": "en", "values": { "en": "A set", "fr-CA": "Un set" } })
    );
    assert_eq!(v[5], s("A set"));
    assert_eq!(jsonb(&v[6]), json!(["code", { "k": 1 }]));
    assert_eq!(v[7], s(AT));
    assert_eq!(v.len(), 8);
    // The revision takes its id from the stream.
    let statement = write(
        TYPE_REVISED,
        TYPE_STREAM,
        with(type_payload(), "referenceTypeId", Some(json!("x"))),
    );
    assert_eq!(statement.sql, TYPE_REVISED_SQL);
    assert_eq!(statement.values[0], s("rt_1"));
    assert_eq!(statement.values.len(), 8);
    // Anything but an array is the empty list.
    for keys in [
        None,
        Some(Value::Null),
        Some(json!("code")),
        Some(json!({ "a": 1 })),
    ] {
        let v = write(
            TYPE_CREATED,
            TYPE_STREAM,
            with(type_payload(), "attributeKeys", keys),
        )
        .values;
        assert_eq!(v[6], s("[]"));
    }
}

#[test]
fn a_record_upserts_and_updates_its_attributes_and_relationships() {
    let statement = write(RECORD_CREATED, RECORD_STREAM, record_payload());
    assert_eq!(statement.sql, RECORD_CREATED_SQL);
    let v = &statement.values;
    assert_eq!(v[0], s("rr_1"));
    assert_eq!(v[1], s("set"));
    assert_eq!(v[2], s("base"));
    assert_eq!(v[4], s("Base"));
    assert_eq!(v[6], s(""));
    assert_eq!(jsonb(&v[7]), json!({ "code": "BS", "n": [1, 2.5] }));
    assert_eq!(jsonb(&v[8]), json!([{ "type": "game", "key": "mtg" }]));
    assert_eq!(v[9], s(AT));
    assert_eq!(v.len(), 10);
    let statement = write(
        RECORD_REVISED,
        RECORD_STREAM,
        with(record_payload(), "referenceRecordId", None),
    );
    assert_eq!(statement.sql, RECORD_REVISED_SQL);
    assert_eq!(statement.values[0], s("rr_1"));
    // Anything but an object is the empty record; anything but an array the
    // empty list.
    for other in [None, Some(Value::Null), Some(json!([1])), Some(json!("x"))] {
        let v = write(
            RECORD_CREATED,
            RECORD_STREAM,
            with(record_payload(), "attributes", other.clone()),
        )
        .values;
        assert_eq!(v[7], s("{}"));
        if other != Some(json!([1])) {
            let v = write(
                RECORD_CREATED,
                RECORD_STREAM,
                with(record_payload(), "relationships", other),
            )
            .values;
            assert_eq!(v[8], s("[]"));
        }
    }
    let v = write(
        RECORD_CREATED,
        RECORD_STREAM,
        with(record_payload(), "relationships", Some(json!({ "a": 1 }))),
    )
    .values;
    assert_eq!(v[8], s("[]"));
}

#[test]
fn a_status_change_updates_by_stream_id() {
    for (kind, stream, sql, id) in [
        (TYPE_PUBLISHED, TYPE_STREAM, TYPE_STATUS_SQL, "rt_1"),
        (RECORD_PUBLISHED, RECORD_STREAM, RECORD_STATUS_SQL, "rr_1"),
    ] {
        assert_eq!(
            write(kind, stream, json!({})),
            Statement {
                sql,
                values: vec![s(id), s("active"), s(AT)]
            }
        );
    }
    for (kind, status) in [
        (TYPE_DEPRECATED, "deprecated"),
        (TYPE_ARCHIVED, "archived"),
        (RECORD_DEPRECATED, "deprecated"),
        (RECORD_ARCHIVED, "archived"),
    ] {
        let stream = if is_record(kind) {
            RECORD_STREAM
        } else {
            TYPE_STREAM
        };
        assert_eq!(
            write(kind, stream, json!({ "status": "x" })).values[1],
            s(status)
        );
    }
}

#[test]
fn absent_texts_and_scalars_bind_as_the_incumbent_sends_them() {
    let mut data = with(type_payload(), "name", None);
    data["description"] = Value::Null;
    data["key"] = json!(7);
    let v = write(TYPE_CREATED, TYPE_STREAM, data).values;
    let empty = json!({ "defaultLocale": "en", "values": {} });
    assert_eq!((jsonb(&v[2]), v[3].clone()), (empty.clone(), s("")));
    assert_eq!((jsonb(&v[4]), v[5].clone()), (empty, s("")));
    assert_eq!(v[1], s("7"));
    // A missing id or type key binds NULL, which PostgreSQL refuses.
    assert_eq!(
        write(
            TYPE_CREATED,
            TYPE_STREAM,
            with(type_payload(), "referenceTypeId", None)
        )
        .values[0],
        None
    );
    let v = write(
        RECORD_CREATED,
        RECORD_STREAM,
        with(record_payload(), "typeKey", Some(json!(true))),
    )
    .values;
    assert_eq!(v[1], s("true"));
    assert_eq!(
        write(
            RECORD_CREATED,
            RECORD_STREAM,
            with(record_payload(), "typeKey", None)
        )
        .values[1],
        None
    );
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A stream outside its family's prefix throws in every handler but
    // created, even beside a member this port stalls on; the other family's
    // prefix is outside it too.
    for kind in EVENT_TYPES
        .into_iter()
        .filter(|k| *k != TYPE_CREATED && *k != RECORD_CREATED)
    {
        let wrong = if is_record(kind) {
            TYPE_STREAM
        } else {
            RECORD_STREAM
        };
        let mut data = record_payload();
        data["key"] = json!(["x"]);
        assert_eq!(planned(kind, wrong, data), Err(Stop::Poison), "{kind}");
    }
    assert!(planned(TYPE_CREATED, RECORD_STREAM, type_payload()).is_ok());
    assert!(planned(RECORD_CREATED, "other", record_payload()).is_ok());
    // A localized key normalizeLocaleCode throws on, even beside a stall.
    let mut data = with(
        type_payload(),
        "name",
        Some(json!({ "values": { "english": "Set", "é": "x" } })),
    );
    data["key"] = json!({ "a": 1 });
    assert_eq!(planned(TYPE_CREATED, TYPE_STREAM, data), Err(Stop::Poison));
    // Across the two maps, in either order.
    let foreign = json!({ "values": { "en": "Face", "fr-é": "x" } });
    let throws = json!({ "values": { "english": "x" } });
    for (kind, stream, payload) in [
        (TYPE_CREATED, TYPE_STREAM, type_payload()),
        (TYPE_REVISED, TYPE_STREAM, type_payload()),
        (RECORD_CREATED, RECORD_STREAM, record_payload()),
        (RECORD_REVISED, RECORD_STREAM, record_payload()),
    ] {
        assert_eq!(
            planned(
                kind,
                stream,
                with(payload.clone(), "name", Some(foreign.clone()))
            ),
            Err(Stop::ForeignLocale)
        );
        let mut data = with(payload.clone(), "name", Some(foreign.clone()));
        data["description"] = throws.clone();
        assert_eq!(planned(kind, stream, data), Err(Stop::Poison));
        let mut data = with(payload, "name", Some(throws.clone()));
        data["description"] = foreign.clone();
        assert_eq!(planned(kind, stream, data), Err(Stop::Poison));
    }
}

#[test]
fn shapes_this_port_does_not_build_stall() {
    assert_eq!(
        planned(TYPE_CREATED, TYPE_STREAM, json!("text")),
        Err(Stop::Data)
    );
    assert_eq!(
        planned(RECORD_ARCHIVED, RECORD_STREAM, json!([1])),
        Err(Stop::Data)
    );
    assert_eq!(
        planned(
            TYPE_CREATED,
            TYPE_STREAM,
            with(type_payload(), "key", Some(json!(["a"])))
        ),
        Err(Stop::ArrayBind("key"))
    );
    assert_eq!(
        planned(
            RECORD_REVISED,
            RECORD_STREAM,
            with(record_payload(), "typeKey", Some(json!({ "a": 1 })))
        ),
        Err(Stop::ObjectBind("typeKey"))
    );
    assert_eq!(
        planned(
            RECORD_CREATED,
            RECORD_STREAM,
            with(record_payload(), "referenceRecordId", Some(json!(["a"])))
        ),
        Err(Stop::ArrayBind("referenceRecordId"))
    );
    assert_eq!(
        planned(
            TYPE_REVISED,
            TYPE_STREAM,
            with(
                type_payload(),
                "name",
                Some(json!({ "values": { "ß-x": "a" } }))
            )
        ),
        Err(Stop::ForeignLocale)
    );
    assert_eq!(
        planned("catalog.reference-type.viewed", TYPE_STREAM, json!(1)),
        Ok(None)
    );
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    for (kind, stream, surface) in [
        (TYPE_PUBLISHED, TYPE_STREAM, "reference-types"),
        (RECORD_PUBLISHED, RECORD_STREAM, "reference-records"),
    ] {
        let (key, topic, patch) = invalidation(&fact(kind, stream, json!({})));
        assert_eq!(key, format!("{surface}:{stream}"));
        assert_eq!(topic, format!("catalog:admin:{surface}"));
        assert_eq!(
            patch,
            json!({
                "kind": "projection.patch",
                "context": "catalog",
                "projection": "catalog-reference-data-projection",
                "topics": [topic],
                "changes": [{
                    "op": "summary",
                    "entity": "catalog.adminProjection",
                    "id": format!("{surface}:{stream}"),
                    "value": { "surface": surface, "id": stream, "eventType": kind },
                }],
            })
        );
    }
    let (key, _, _) = invalidation(&fact(RECORD_CREATED, "", json!({})));
    assert_eq!(key, format!("reference-records:{RECORD_CREATED}"));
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
    // No predicate: every handled fact records its patch.
    assert!(!include_str!("../../../api/runtime.ts").contains("shouldInvalidate"));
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
    for surface in ADMIN_SURFACES {
        assert!(catalog_topic(&admin_topic(surface)));
    }
    for topic in [
        "catalog:admin:other",
        "catalog:admin",
        "catalog:admin:reference-types:x",
        "catalog:public:reference-types",
        "item:rt_1",
        "public:market",
    ] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}
