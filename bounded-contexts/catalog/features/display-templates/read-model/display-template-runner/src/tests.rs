use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.display-template-dt_1";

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
        "displayTemplateId": "dt_1",
        "key": "card-title",
        "name": { "defaultLocale": "en", "values": { "en": "Card title", "fr": "Titre" } },
        "description": { "defaultLocale": "en", "values": { "en": " Shown on cards " } },
        "target": { "kind": "category", "id": "cat_1" },
        "priority": 10,
        "titleTemplate": "{name}",
        "subtitleTemplate": null,
        "requiredFieldKeys": ["name", "set"],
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
/// of its own; its handler set is the display templates module's own,
/// wrapped for the admin surface this port invalidates.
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
        r#"      createProjectionHandlerSet({
        projectionName: "catalog-display-template-projection",
        handlers: withCatalogAdminRealtimeInvalidation(buildDisplayTemplateProjectionHandlers(deps.db), deps.db, {
          projectionName: "catalog-display-template-projection",
          surface: "display-templates",
        }),
      }),"#
    ));
}

/// The statements are the incumbent's text, with their binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [UPSERT_SQL, STATUS_SQL] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 2);
    assert!(incumbent.contains(r#"const STREAM_PREFIX = "catalog.display-template-";"#));
    assert!(incumbent.contains(
        r#"import { resolveLocalizedTextMap, type LocalizedTextMap } from "../../../support/runtime-support/common";"#
    ));
    assert!(incumbent.contains(
        r#"    [
      input.displayTemplateId,
      input.key,
      JSON.stringify(input.name),
      resolveLocalizedTextMap(input.name),
      JSON.stringify(input.description),
      resolveLocalizedTextMap(input.description),
      input.target.kind,
      input.target.kind === "global" ? null : (input.target.id ?? null),
      input.priority,
      input.titleTemplate,
      input.subtitleTemplate,
      JSON.stringify(input.requiredFieldKeys ?? []),
      input.status,
      input.updatedAt,
    ],"#
    ));
    assert!(incumbent.contains("    displayTemplateId,\n    status,\n    updatedAt,\n  ]);"));
    assert_eq!(incumbent.matches("        status: \"draft\",").count(), 1);
    assert_eq!(incumbent.matches("        status: null,").count(), 1);
    assert_eq!(
        incumbent
            .matches("extractIdFromStreamId(event.streamId, STREAM_PREFIX)")
            .count(),
        4
    );
    for status in ["active", "deprecated", "archived"] {
        assert_eq!(
            incumbent
                .matches(&format!("        \"{status}\",\n"))
                .count(),
            1,
            "{status}"
        );
    }
}

/// `resolveLocalizedTextMap` is the shared localization contract's, called
/// with the default locale; `resolve` reproduces this body.
#[test]
fn resolve_mirrors_the_localization_contract() {
    let common = include_str!("../../../../../support/runtime-support/common.ts");
    assert!(common.contains(
        "  resolveLocalizedTextMap,\n  type LocalizedTextMap,\n} from \"@chase-sets/localization\";"
    ));
    let core = include_str!("../../../../../../../contracts/localization/core.ts");
    assert!(core.contains(
        r#"export function resolveLocalizedTextMap(
  value: LocalizedTextMap | null | undefined,
  locale: string = defaultLocale,
): string {
  if (!value) {
    return "";
  }

  const requestedLocale = normalizeLocaleCode(locale);

  return value.values[requestedLocale] ?? value.values[value.defaultLocale] ?? value.values.en ?? "";
}"#
    ));
    assert!(core.contains(r#"export const defaultLocale: SupportedLocale = "en";"#));
}

#[test]
fn created_upserts_a_draft_with_the_stored_texts() {
    let statement = write(CREATED, payload());
    assert_eq!(statement.sql, UPSERT_SQL);
    let v = &statement.values;
    assert_eq!(v.len(), 14);
    assert_eq!(v[0], s("dt_1"));
    assert_eq!(v[1], s("card-title"));
    assert_eq!(jsonb(&v[2]), payload()["name"]);
    assert_eq!(v[3], s("Card title"));
    // The description is stored and resolved as given, not trimmed.
    assert_eq!(jsonb(&v[4]), payload()["description"]);
    assert_eq!(v[5], s(" Shown on cards "));
    assert_eq!(v[6], s("category"));
    assert_eq!(v[7], s("cat_1"));
    assert_eq!(v[8], s("10"));
    assert_eq!(v[9], s("{name}"));
    assert_eq!(v[10], None);
    assert_eq!(v[11], s(r#"["name","set"]"#));
    assert_eq!(v[12], s("draft"));
    assert_eq!(v[13], s(AT));
}

#[test]
fn revised_takes_its_id_from_the_stream_and_keeps_the_status() {
    let statement = write(REVISED, with("displayTemplateId", Some(json!("other"))));
    assert_eq!(statement.values[0], s("dt_1"));
    assert_eq!(statement.values[12], None);
    assert_eq!(
        planned(REVISED, "catalog.display-templates-dt_1", payload()),
        Err(Stop::Poison)
    );
}

#[test]
fn a_status_change_updates_by_stream_id() {
    for (kind, status) in [
        (PUBLISHED, "active"),
        (DEPRECATED, "deprecated"),
        (ARCHIVED, "archived"),
    ] {
        let statement = write(kind, json!({}));
        assert_eq!(statement.sql, STATUS_SQL);
        assert_eq!(statement.values, vec![s("dt_1"), s(status), s(AT)]);
        assert_eq!(
            planned(kind, "catalog.field-dt_1", json!({})),
            Err(Stop::Poison)
        );
    }
    assert_eq!(
        planned("catalog.display-template.viewed", STREAM, json!({})),
        Ok(None)
    );
    assert_eq!(planned(PUBLISHED, STREAM, json!("x")), Err(Stop::Data));
}

#[test]
fn a_global_target_drops_its_id_and_absent_members_bind_null() {
    let v = write(
        CREATED,
        with("target", Some(json!({ "kind": "global", "id": "ignored" }))),
    )
    .values;
    assert_eq!((v[6].clone(), v[7].clone()), (s("global"), None));
    let v = write(CREATED, with("target", Some(json!({ "id": "cat_9" })))).values;
    assert_eq!((v[6].clone(), v[7].clone()), (None, s("cat_9")));
    // A target that is not an object has neither member.
    for target in [json!("global"), json!(3), json!(["global"])] {
        let v = write(CREATED, with("target", Some(target))).values;
        assert_eq!((v[6].clone(), v[7].clone()), (None, None));
    }
    let mut data = payload();
    for member in [
        "key",
        "priority",
        "titleTemplate",
        "subtitleTemplate",
        "requiredFieldKeys",
        "description",
    ] {
        data.as_object_mut().unwrap().remove(member);
    }
    let v = write(CREATED, data).values;
    assert_eq!(v[1], None);
    assert_eq!(v[4], None);
    assert_eq!(v[5], s(""));
    assert_eq!(
        (v[8].clone(), v[9].clone(), v[10].clone()),
        (None, None, None)
    );
    assert_eq!(v[11], s("[]"));
    let v = write(CREATED, with("requiredFieldKeys", Some(Value::Null))).values;
    assert_eq!(v[11], s("[]"));
    // JSON null is stringified, not bound as NULL.
    let v = write(CREATED, with("description", Some(Value::Null))).values;
    assert_eq!((v[4].clone(), v[5].clone()), (s("null"), s("")));
    let v = write(
        CREATED,
        with("requiredFieldKeys", Some(json!({ "b": 1.50, "a": [true] }))),
    )
    .values;
    assert_eq!(jsonb(&v[11]), json!({ "a": [true], "b": 1.5 }));
}

#[test]
fn scalars_bind_as_the_incumbent_sends_them() {
    let mut data = payload();
    let map = data.as_object_mut().unwrap();
    map.insert("key".into(), json!(7));
    map.insert("priority".into(), json!("3"));
    map.insert("titleTemplate".into(), json!(true));
    map.insert("subtitleTemplate".into(), json!(1e21));
    let v = write(CREATED, data).values;
    assert_eq!(v[1], s("7"));
    assert_eq!(v[8], s("3"));
    assert_eq!(v[9], s("true"));
    assert_eq!(v[10], s("1e+21"));
}

#[test]
fn resolve_follows_the_lookup_order() {
    let r = |value: Value| resolve(Some(&value), "name");
    assert_eq!(resolve(None, "name"), Ok(s("")));
    for falsy in [
        Value::Null,
        json!(false),
        json!(""),
        json!(0),
        json!(-0.0),
        json!([1]),
    ] {
        assert_eq!(r(falsy.clone()), Ok(s("")), "{falsy}");
    }
    assert_eq!(
        r(json!({ "values": { "en": "Hi", "fr": "Salut" } })),
        Ok(s("Hi"))
    );
    // English, then the map's default locale, else empty; nulls fall through.
    assert_eq!(
        r(json!({ "defaultLocale": "fr", "values": { "en": null, "fr": "Salut" } })),
        Ok(s("Salut"))
    );
    assert_eq!(r(json!({ "values": { "fr": "Salut" } })), Ok(s("")));
    // An absent default locale looks up the key "undefined".
    assert_eq!(r(json!({ "values": { "undefined": "U" } })), Ok(s("U")));
    // The found value is bound as it is.
    assert_eq!(r(json!({ "values": { "en": 5 } })), Ok(s("5")));
    assert_eq!(r(json!({ "values": { "en": false } })), Ok(s("false")));
    assert_eq!(r(json!({ "values": { "en": "" } })), Ok(s("")));
    assert_eq!(
        r(json!({ "values": { "en": [1] } })),
        Err(Stop::ArrayBind("name"))
    );
    assert_eq!(
        r(json!({ "values": { "en": {} } })),
        Err(Stop::ObjectBind("name"))
    );
    // An own "__proto__" member is found as stored.
    assert_eq!(
        r(json!({ "defaultLocale": "__proto__", "values": { "__proto__": "P" } })),
        Ok(s("P"))
    );
}

#[test]
fn the_incumbents_throws_quarantine_before_any_stall() {
    // A truthy value without `values`, or with null or absent `values`.
    for name in [
        json!("Plain"),
        json!(3),
        json!(true),
        json!({}),
        json!({ "values": null }),
    ] {
        assert_eq!(
            planned(CREATED, STREAM, with("name", Some(name.clone()))),
            Err(Stop::Poison),
            "{name}"
        );
    }
    assert_eq!(
        planned(CREATED, STREAM, with("description", Some(json!("About")))),
        Err(Stop::Poison)
    );
    for target in [None, Some(Value::Null)] {
        assert_eq!(
            planned(CREATED, STREAM, with("target", target)),
            Err(Stop::Poison)
        );
    }
    // A stall earlier in the bind list does not hide a later throw.
    let mut data = with("key", Some(json!(["k"])));
    let map = data.as_object_mut().unwrap();
    map.insert("name".into(), json!({ "values": "x" }));
    map.insert("target".into(), Value::Null);
    assert_eq!(planned(CREATED, STREAM, data), Err(Stop::Poison));
}

#[test]
fn shapes_this_port_does_not_build_stall() {
    for (member, value, stop) in [
        ("key", json!(["k"]), Stop::ArrayBind("key")),
        ("priority", json!({ "n": 1 }), Stop::ObjectBind("priority")),
        (
            "displayTemplateId",
            json!(["dt"]),
            Stop::ArrayBind("displayTemplateId"),
        ),
        (
            "titleTemplate",
            json!({}),
            Stop::ObjectBind("titleTemplate"),
        ),
        ("name", json!({ "values": "text" }), Stop::Lookup("name")),
        ("name", json!({ "values": ["a"] }), Stop::Lookup("name")),
        (
            "name",
            json!({ "values": {}, "defaultLocale": 1 }),
            Stop::Lookup("name"),
        ),
        (
            "name",
            json!({ "values": {}, "defaultLocale": "toString" }),
            Stop::Lookup("name"),
        ),
        (
            "description",
            json!({ "values": 2 }),
            Stop::Lookup("description"),
        ),
    ] {
        assert_eq!(
            planned(CREATED, STREAM, with(member, Some(value.clone()))),
            Err(stop),
            "{member} {value}"
        );
    }
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("target", Some(json!({ "kind": ["x"] })))
        ),
        Err(Stop::ArrayBind("target.kind"))
    );
    assert_eq!(
        planned(
            CREATED,
            STREAM,
            with("target", Some(json!({ "kind": "category", "id": {} })))
        ),
        Err(Stop::ObjectBind("target.id"))
    );
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(PUBLISHED, STREAM, json!({})));
    assert_eq!(key, format!("display-templates:{STREAM}"));
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": PROJECTION,
            "topics": ["catalog:admin:display-templates"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": format!("display-templates:{STREAM}"),
                "value": { "surface": "display-templates", "id": STREAM, "eventType": PUBLISHED },
            }],
        })
    );
    let (key, _) = invalidation(&fact(CREATED, "", json!({})));
    assert_eq!(key, format!("display-templates:{CREATED}"));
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
        "item:dt_1",
        "public:market",
    ] {
        assert!(!catalog_topic(topic), "{topic}");
    }
}
