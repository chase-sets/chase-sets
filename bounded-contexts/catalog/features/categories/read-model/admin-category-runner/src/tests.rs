use super::*;
use serde_json::json;

const STREAM: &str = "catalog.category-c_a";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        position: 1,
        id: "evt_1".into(),
        stream: stream.into(),
        version: 1,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-20T00:00:00.000Z".into(),
        occurred_at: "2026-12-20T00:00:00.000Z".into(),
        trace_id: None,
    }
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
    assert!(REPLAY.transaction_seconds.is_none());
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

/// Catalog declares no group for this projection, so the runtime gives it a
/// local one: revision 1 and no reset of its own. Its handler set is the
/// admin pages module's, gated on the category projection and wrapped for the
/// admin surface this port invalidates.
#[test]
fn the_handler_set_is_the_incumbents() {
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
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-admin-category-projection",
      handlers: withCatalogAdminRealtimeInvalidation(
        afterCatalogSourceProjections(buildCatalogAdminCategoryProjectionHandlers(deps.db), deps.db),
        deps.db,
        { projectionName: "catalog-admin-category-projection", surface: "categories" },
      ),
    }),"#
    ));
}

/// The gate asks the category projection's checkpoint about each fact, on the
/// handler's own database, and a miss is a dependency wait.
#[test]
fn the_gate_is_the_incumbents() {
    let gate = include_str!("../../../../../support/projection-support/source-projection-gate.ts");
    assert!(gate.contains(r#"  category: "catalog-category-projection","#));
    for line in [
        r#"const sourceProjectionKey = localProjectionCheckpointKey("catalog", sourceProjectionName);"#,
        "const applied = await hasProjectionAppliedEvent(resolveProjectionDb(context, db), sourceProjectionKey, {",
        "if (!applied) {",
        "throw createProjectionDependencyWaitError(",
        "await handler(event, context);",
    ] {
        assert_eq!(gate.matches(line).count(), 1, "{line}");
    }
    let applied = gate.find("const applied").unwrap();
    assert!(applied < gate.find("await handler(event, context);").unwrap());
    assert_eq!(
        SOURCE_PROJECTION_KEY,
        "catalog-category-projection:catalog:v1"
    );
}

/// The statements are the incumbent's text where it binds a value; the page
/// refresh keeps its column list and conflict clause and reads its values in
/// the statement (see `refresh!`).
#[test]
fn the_statements_are_the_incumbent_text() {
    let pages = include_str!("../../admin-projection.ts");
    for sql in [CATEGORY_SQL, CHILDREN_SQL] {
        assert_eq!(pages.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    for sql in [DELETE_LIST_SQL, DELETE_DETAIL_SQL] {
        assert_eq!(
            pages
                .matches(&format!("await db.query(`{sql}`, [categoryId]);"))
                .count(),
            1,
            "{sql}"
        );
    }
    assert_eq!(pages.matches("db.query").count(), 5);
    assert_eq!(
        pages
            .matches(&format!("`INSERT INTO ${{tableName}} {COLUMNS} VALUES ("))
            .count(),
        1
    );
    assert_eq!(pages.matches(CONFLICT).count(), 1);
    // One read of the category feeds both page rows.
    assert!(REFRESH_SQL.starts_with("WITH category AS (\n  SELECT "));
    assert_eq!(
        REFRESH_SQL
            .matches("FROM catalog_categories AS category")
            .count(),
        1
    );
    assert_eq!(REFRESH_SQL.matches(" SELECT * FROM category\n").count(), 2);
    assert_eq!(REFRESH_SQL.matches(COLUMNS).count(), 2);
    assert_eq!(REFRESH_SQL.matches(CONFLICT).count(), 2);
    assert!(REFRESH_SQL.ends_with(CONFLICT));
    let list = REFRESH_SQL
        .find(&format!(
            "INSERT INTO catalog_admin_category_list_pages {COLUMNS}"
        ))
        .unwrap();
    let detail = REFRESH_SQL
        .find(&format!(
            "INSERT INTO catalog_admin_category_detail_pages {COLUMNS}"
        ))
        .unwrap();
    assert!(list < detail);
    for line in [
        "JSON.stringify(category.name_i18n),",
        "JSON.stringify(category.description_i18n),",
        "category.parent_category_id && parentCategoryName",
        "? JSON.stringify({ categoryId: category.parent_category_id, name: parentCategoryName })",
        "category.display_order,",
        "JSON.stringify(category.marketplace_facts ?? {}),",
        "category.updated_at,",
        r#"(await loadNameMap(db, "catalog_categories", "category_id", "name", [category.parent_category_id])).get("#,
        r#"await refreshCategoryPageRow(db, "catalog_admin_category_list_pages", category, parentCategoryName);"#,
        r#"await refreshCategoryPageRow(db, "catalog_admin_category_detail_pages", category, parentCategoryName);"#,
        r#"const CATEGORY_STREAM_PREFIX = "catalog.category-";"#,
        "await refreshCatalogAdminCategoryPages(db, event.data.categoryId as string);",
    ] {
        assert_eq!(pages.matches(line).count(), 1, "{line}");
    }
    assert_eq!(
        pages
            .matches(
                "await refreshCategoryAndChildren(extractIdFromStreamId(event.streamId, CATEGORY_STREAM_PREFIX));"
            )
            .count(),
        4
    );
    assert_eq!(STREAM_PREFIX, "catalog.category-");
}

#[test]
fn only_its_types_are_subscribed_and_a_non_object_stalls() {
    for kind in EVENT_TYPES {
        assert_eq!(subscribed(&fact(kind, STREAM, json!({}))), Ok(true));
        assert_eq!(subscribed(&fact(kind, STREAM, json!([]))), Err(Stop::Data));
        assert_eq!(
            subscribed(&fact(kind, STREAM, Value::Null)),
            Err(Stop::Data)
        );
    }
    assert_eq!(
        subscribed(&fact("catalog.category.viewed", STREAM, json!(1))),
        Ok(false)
    );
    assert_eq!(
        refresh(&fact("catalog.category.viewed", STREAM, json!({}))),
        Ok(None)
    );
}

#[test]
fn created_refreshes_its_payload_id_alone() {
    let created = |payload| refresh(&fact(CREATED, "elsewhere", payload));
    assert_eq!(
        created(json!({"categoryId": "c_b"})),
        Ok(Some(Refresh {
            category: Some("c_b".into()),
            children: false
        }))
    );
    assert_eq!(
        created(json!({"categoryId": 7})),
        Ok(Some(Refresh {
            category: Some("7".into()),
            children: false
        }))
    );
    for payload in [json!({}), json!({"categoryId": null})] {
        assert_eq!(
            created(payload),
            Ok(Some(Refresh {
                category: None,
                children: false
            }))
        );
    }
    assert_eq!(
        created(json!({"categoryId": ["c"]})),
        Err(Stop::ArrayBind("categoryId"))
    );
    assert_eq!(
        created(json!({"categoryId": {"c": 1}})),
        Err(Stop::ObjectBind("categoryId"))
    );
}

#[test]
fn every_other_handler_refreshes_the_stream_category_and_its_children() {
    for kind in [ARCHIVED, DEPRECATED, PUBLISHED, REVISED] {
        assert_eq!(
            refresh(&fact(kind, STREAM, json!({"categoryId": ["ignored"]}))),
            Ok(Some(Refresh {
                category: Some("c_a".into()),
                children: true
            }))
        );
        assert_eq!(
            refresh(&fact(kind, "catalog.category-", json!({}))),
            Ok(Some(Refresh {
                category: Some(String::new()),
                children: true
            }))
        );
        assert_eq!(
            refresh(&fact(kind, "catalog.categoryx-c_a", json!({}))),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let (key, patch) = invalidation(&fact(PUBLISHED, STREAM, json!({})));
    assert_eq!(key, "categories:catalog.category-c_a");
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": "catalog-admin-category-projection",
            "topics": ["catalog:admin:categories"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": "categories:catalog.category-c_a",
                "value": {
                    "surface": "categories",
                    "id": "catalog.category-c_a",
                    "eventType": PUBLISHED,
                },
            }],
        })
    );
    let (key, _) = invalidation(&fact(CREATED, "", json!({})));
    assert_eq!(key, format!("categories:{CREATED}"));
    let wrapper =
        include_str!("../../../../../support/projection-support/realtime-invalidation.ts");
    for line in [
        "await handler(event, context);",
        "const id = event.streamId || eventType;",
        "const topics = [catalogRealtimeTopics.adminSurface(input.surface)];",
        "patchKey: `${input.surface}:${id}`,",
        "recordedAt: event.timing.recordedAt,",
        "topicPolicyManifest: catalogRealtimeTopicPolicyManifest,",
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
        "eventType: input.eventType,",
    ] {
        assert_eq!(patches.matches(line).count(), 1, "{line}");
    }
}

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
    assert!(!catalog_topic("catalog:admin:unknown"));
    assert!(!catalog_topic("catalog:admin:categories:x"));
}
