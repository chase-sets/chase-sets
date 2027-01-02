use super::*;
use chase_sets_projection_runner::js;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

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

fn s(v: &str) -> Option<String> {
    Some(v.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:collections.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Collections' worker graph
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
    assert!(matches!(REPLAY.cascades, Cascades::Bounded { .. }));
    assert_eq!(REPLAY.pass_timeout.as_secs(), 40);
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    // With neither set, a statement of the incumbent has the time of its transaction.
    let limits = include_str!(
        "../../../../../../../../infrastructure/bounded-context-runtime/projection-transactions.ts"
    );
    assert!(limits.contains("const DEFAULT_PROJECTION_TRANSACTION_TIMEOUT_MS = 30_000;"));
    assert_eq!(REPLAY.statement_seconds.get(), 30);
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let handlers = s["handlers"].as_object().unwrap();
    assert_eq!(handlers.len(), EVENT_TYPES.len());
    assert!(EVENT_TYPES.iter().all(|t| handlers.contains_key(*t)));
    // The subscription is exactly the mirror's handler set.
    let mut subscribed = EVENT_TYPES.to_vec();
    let mut handled = MIRROR.handlers();
    subscribed.sort_unstable();
    handled.sort_unstable();
    assert_eq!(subscribed, handled);
}

/// The incumbent group declares a truncating reset over its own tables, which
/// this runner's reset runs.
#[test]
fn the_group_declares_a_truncating_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let index = include_str!("../../../../../../index.ts");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
    assert!(index.contains(
        "\"catalog.collections-catalog-product-projection\": () => buildSavedListCatalogProjectionHandlers(services.db),"
    ));
}

/// The options are Collections' and the statements name its tables, so a
/// change to either fails here.
#[test]
fn the_options_and_statements_are_the_incumbent_ones() {
    let projection = include_str!("../../projection.ts");
    for option in [
        "tablePrefix: \"collections_catalog\",",
        "published: \"active\",",
        "retired: \"retired\",",
        "archived: \"missing\",",
        "refreshProductSchemaOnItemPublished: true,",
        "blueprintDraftStatusOnUpsert: false,",
        "optionalHandlers: { displayIdentityResolved: true },",
    ] {
        assert!(projection.contains(option), "{option}");
    }
    assert!(!projection.contains("metadataRevised"));
    assert_eq!(
        (MIRROR.published, MIRROR.retired, MIRROR.archived),
        ("active", "retired", "missing")
    );
    const { assert!(MIRROR.refresh_on_publish && !MIRROR.draft_status) };
    const { assert!(!MIRROR.metadata_revised && MIRROR.display_identity) };
    let mirror = include_str!(
        "../../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts"
    )
    .replace("${tables.items}", "collections_catalog_items")
    .replace("${tables.blueprints}", "collections_catalog_blueprints")
    .replace("${tables.dimensions}", "collections_catalog_dimensions")
    .replace(
        "${tables.dimensionOptions}",
        "collections_catalog_dimension_options",
    )
    .replace("${idColumn}", "dimension_id")
    .replace("${nameColumn}", "name")
    .replace("${table}", "collections_catalog_dimensions");
    let sql = MIRROR.statements;
    for statement in [
        sql.names,
        sql.blueprint,
        sql.choices,
        sql.item,
        sql.item_schema,
        sql.blueprint_schema,
        sql.by_dimension,
        sql.by_option,
        sql.item_status,
        sql.dimension,
        sql.option,
        sql.item_created,
        sql.blueprint_assigned,
        sql.item_published,
        sql.blueprint_created,
        sql.blueprint_revised,
        sql.blueprint_rules,
        sql.blueprint_order,
        sql.blueprint_published,
        sql.display_identity,
    ] {
        assert!(mirror.contains(&format!("`{statement}`")), "{statement}");
    }
}

/// The shared crate's JavaScript helpers are the shared runner's.
#[test]
fn the_mirror_helpers_agree_with_the_runner() {
    for text in [
        "",
        " a ",
        "\u{feff}\u{a0}b\u{85}",
        "\u{3000}c\u{2029}",
        "\u{180e}d",
    ] {
        assert_eq!(
            chase_sets_catalog_mirror::js::trim(text),
            js::trim(text),
            "{text:?}"
        );
    }
    for value in [
        json!(null),
        json!([1.0, 5e-7, 1e21, -0.0, 1.5e300, 123456789012345680000.0]),
        json!({"a": "\u{2028}\"\\", "b": [true, false, {}], "c": "\u{1f600}"}),
    ] {
        assert_eq!(
            chase_sets_catalog_mirror::js::stringify(&value),
            js::stringify(&value)
        );
    }
}

#[test]
fn a_fact_plans_the_mirror_steps_for_its_subscribed_type() {
    assert_eq!(
        plan(&fact(
            DISPLAY_IDENTITY_EVENT,
            "catalog.item-itm_1",
            json!({"catalogItemId": "itm_1", "title": "T", "subtitle": "  "})
        ))
        .unwrap(),
        vec![
            Op::Write(
                MIRROR.statements.display_identity,
                vec![s("itm_1"), s("en"), s("T"), None, s(AT)]
            ),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    // A publication writes Collections' status and refreshes the item's schema.
    assert_eq!(
        plan(&fact(ITEM_PUBLISHED_EVENT, "catalog.item-itm_1", json!({}))).unwrap(),
        vec![
            Op::Write(
                MIRROR.statements.item_published,
                vec![s("itm_1"), s("active"), s(AT)]
            ),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    for (kind, status) in [
        (ITEM_RETIRED_EVENT, "retired"),
        (ITEM_ARCHIVED_EVENT, "missing"),
    ] {
        assert_eq!(
            plan(&fact(kind, "catalog.item-itm_1", json!({}))).unwrap(),
            vec![Op::Write(
                MIRROR.statements.item_status,
                vec![s("itm_1"), s(status), s(AT)]
            )]
        );
    }
    // Blueprints carry no status.
    assert_eq!(
        plan(&fact(
            BLUEPRINT_CREATED_EVENT,
            "x",
            json!({"blueprintId": "bp", "name": "B"})
        ))
        .unwrap(),
        vec![Op::Write(
            MIRROR.statements.blueprint_created,
            vec![s("bp"), s("B"), s(AT)]
        )]
    );
    // An unsubscribed type plans nothing, even with a payload that is not an object.
    assert!(
        plan(&fact(
            "catalog.catalog-item.metadata-revised",
            "x",
            json!(null)
        ))
        .unwrap()
        .is_empty()
    );
    let refusal = plan(&fact(ITEM_ARCHIVED_EVENT, "x", json!([1]))).unwrap_err();
    assert_eq!(refusal, Refusal::Data);
    assert!(!refusal.quarantines());
}
