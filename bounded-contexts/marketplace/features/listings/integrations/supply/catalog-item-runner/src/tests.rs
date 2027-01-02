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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v4"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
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
    // The subscription is exactly the mirror's handler set and Marketplace's own.
    let mut subscribed = EVENT_TYPES.to_vec();
    let mut handled = MIRROR.handlers();
    handled.extend(OWN_HANDLERS);
    subscribed.sort_unstable();
    handled.sort_unstable();
    assert_eq!(subscribed, handled);
}

#[test]
fn the_group_declares_a_replay_only_reset() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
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
    let index = include_str!("../../../../../../index.ts");
    assert!(!index.contains(&format!("\"{PROJECTION}\":")));
    assert!(index.contains(
        "\"catalog.marketplace-catalog-item-projection\": () => buildMarketplaceCatalogProjectionHandlers(services.db),"
    ));
    // The group's own reset clears the parts staged under its subscription's
    // checkpoint key, which is this one.
    assert!(index.contains("group.projectionName === \"marketplace-catalog-item-projection\" ||"));
    assert!(index.contains("await resetProductMeasurePublicationParts("));
}

/// The options are Marketplace's and the statements name its tables, so a
/// change to either fails here.
#[test]
fn the_options_and_statements_are_the_incumbent_ones() {
    let source = include_str!("../../supply-projection.ts");
    let start = source
        .find("export function buildMarketplaceCatalogProjectionHandlers")
        .unwrap();
    let end = source
        .find("async function markMarketplaceSupplyHoldTerminal")
        .unwrap();
    let projection = &source[start..end];
    for option in [
        "tablePrefix: \"marketplace_catalog\",",
        "itemStatusTransitions: { retired: \"retired\" },",
        "optionalHandlers: { displayIdentityResolved: true },",
        "...buildProductMeasurePublicationHandlers(db, measurePublicationCheckpointKey, async (event, context) => {",
        "return \"Unnamed category\";",
    ] {
        assert!(projection.contains(option), "{option}");
    }
    for unset in [
        "refreshProductSchemaOnItemPublished",
        "blueprintDraftStatusOnUpsert",
        "metadataRevised",
    ] {
        assert!(!projection.contains(unset), "{unset}");
    }
    // The staging key is the subscription's checkpoint key.
    assert!(
        source.contains("subscription.projectionName === \"marketplace-catalog-item-projection\",")
    );
    assert_eq!(
        (MIRROR.published, MIRROR.retired, MIRROR.archived),
        ("active", "retired", "archived")
    );
    const { assert!(!MIRROR.refresh_on_publish && MIRROR.draft_status) };
    const { assert!(!MIRROR.metadata_revised && MIRROR.display_identity) };
    for statement in [
        sql::REPLACE_MEASURES,
        sql::ASSIGN_CATEGORY,
        sql::REMOVE_CATEGORY,
        sql::CREATE_CATEGORY,
        sql::REVISE_CATEGORY,
        sql::PUBLISH_CATEGORY,
        sql::DEPRECATE_CATEGORY,
        sql::ARCHIVE_CATEGORY,
    ] {
        assert!(
            projection.contains(&format!("`{statement}`")),
            "{statement}"
        );
    }
    let staging = include_str!(
        "../../../../../../../../infrastructure/event-core-postgres/measure-publication-staging.ts"
    );
    for statement in [sql::STAGE, sql::PURGE, sql::TAKE, sql::RESET_PARTS] {
        assert!(staging.contains(&format!("`{statement}`")), "{statement}");
    }
    let mirror = include_str!(
        "../../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts"
    )
    .replace("${tables.items}", "marketplace_catalog_items")
    .replace("${tables.blueprints}", "marketplace_catalog_blueprints")
    .replace("${tables.dimensions}", "marketplace_catalog_dimensions")
    .replace(
        "${tables.dimensionOptions}",
        "marketplace_catalog_dimension_options",
    )
    .replace("${idColumn}", "dimension_id")
    .replace("${nameColumn}", "name")
    .replace("${table}", "marketplace_catalog_dimensions");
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
        sql.blueprint_created_draft,
        sql.blueprint_revised_draft,
        sql.blueprint_rules,
        sql.blueprint_order,
        sql.blueprint_published_draft,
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
    // Retirement writes Marketplace's status; archive keeps the default.
    for (kind, status) in [
        (ITEM_RETIRED_EVENT, "retired"),
        (ITEM_ARCHIVED_EVENT, "archived"),
    ] {
        assert_eq!(
            plan(&fact(kind, "catalog.item-itm_1", json!({}))).unwrap(),
            vec![Step::Mirror(Op::Write(
                MIRROR.statements.item_status,
                vec![s("itm_1"), s(status), s(AT)]
            ))]
        );
    }
    assert_eq!(
        plan(&fact(
            DISPLAY_IDENTITY_EVENT,
            "x",
            json!({"catalogItemId": 7, "title": "T"})
        ))
        .unwrap(),
        vec![
            Step::Mirror(Op::Write(
                MIRROR.statements.display_identity,
                vec![s("7"), s("en"), s("T"), None, s(AT)]
            )),
            Step::Mirror(Op::RefreshItem(s("7"))),
        ]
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
    let refusal = plan(&fact(CATEGORY_ARCHIVED_EVENT, "x", json!([1]))).unwrap_err();
    assert_eq!(refusal, Refused::Mirror(Refusal::Data));
    assert!(!refusal.quarantines());
}

#[test]
fn categories_plan_the_incumbent_writes() {
    assert_eq!(
        plan(&fact(
            CATEGORY_ASSIGNED_EVENT,
            "catalog.item-itm_1",
            json!({"categoryId": 5})
        ))
        .unwrap(),
        vec![Step::Write(
            sql::ASSIGN_CATEGORY,
            vec![s("itm_1"), s("5"), s(AT)]
        )]
    );
    assert_eq!(
        plan(&fact(
            CATEGORY_REMOVED_EVENT,
            "catalog.item-itm_1",
            json!({})
        ))
        .unwrap(),
        vec![Step::Write(
            sql::REMOVE_CATEGORY,
            vec![s("itm_1"), None, s(AT)]
        )]
    );
    // `extractIdFromStreamId` throws on another prefix, which quarantines.
    let refusal = plan(&fact(
        CATEGORY_ASSIGNED_EVENT,
        "catalog.items-itm_1",
        json!({"categoryId": "c"}),
    ))
    .unwrap_err();
    assert_eq!(refusal, Refused::Mirror(Refusal::WrongStream));
    assert!(refusal.quarantines());
    assert_eq!(
        plan(&fact(
            CATEGORY_CREATED_EVENT,
            "anything",
            json!({"categoryId": "cat_1", "name": {"defaultLocale": "fr", "values": {"fr": null, "en": "Cards"}}})
        ))
        .unwrap(),
        vec![Step::Write(
            sql::CREATE_CATEGORY,
            vec![s("cat_1"), s("Cards"), s(AT)]
        )]
    );
    assert_eq!(
        plan(&fact(
            CATEGORY_REVISED_EVENT,
            "catalog.category-cat_1",
            json!({"name": "Sealed"})
        ))
        .unwrap(),
        vec![Step::Write(
            sql::REVISE_CATEGORY,
            vec![s("cat_1"), s("Sealed"), s(AT)]
        )]
    );
    for (kind, statement) in [
        (CATEGORY_PUBLISHED_EVENT, sql::PUBLISH_CATEGORY),
        (CATEGORY_DEPRECATED_EVENT, sql::DEPRECATE_CATEGORY),
        (CATEGORY_ARCHIVED_EVENT, sql::ARCHIVE_CATEGORY),
    ] {
        // The slice checks no prefix.
        assert_eq!(
            plan(&fact(kind, "catalog.categoryXcat_1", json!({}))).unwrap(),
            vec![Step::Write(statement, vec![s("cat_1"), s(AT)])]
        );
    }
    let refusal = plan(&fact(
        CATEGORY_CREATED_EVENT,
        "x",
        json!({"categoryId": ["a"], "name": "N"}),
    ))
    .unwrap_err();
    assert!(!refusal.quarantines());
}

#[test]
fn a_category_name_reads_as_category_name_does() {
    let name = |v: Value| category_name(Some(&v));
    assert_eq!(name(json!(" Raw ")).unwrap(), " Raw ");
    for unnamed in [
        json!(null),
        json!(5),
        json!(["Cards"]),
        json!({}),
        json!({"values": "Cards"}),
        json!({"values": null, "en": "Cards"}),
        json!({"values": {"en": 5}}),
        // A non-nullish default skips the English fallback.
        json!({"defaultLocale": "fr", "values": {"fr": 5, "en": "Cards"}}),
        // An inherited member is never nullish.
        json!({"defaultLocale": "constructor", "values": {"en": "Cards"}}),
        json!({"defaultLocale": "__proto__", "values": {"en": "Cards"}}),
    ] {
        assert_eq!(
            name(unnamed.clone()).unwrap(),
            "Unnamed category",
            "{unnamed}"
        );
    }
    assert_eq!(name(json!({"values": {"en": "Cards"}})).unwrap(), "Cards");
    assert_eq!(
        name(json!({"defaultLocale": 7, "values": {"en": "Cards"}})).unwrap(),
        "Cards"
    );
    assert_eq!(
        name(json!({"defaultLocale": "constructor", "values": {"constructor": "Own"}})).unwrap(),
        "Own"
    );
    assert_eq!(
        name(json!({"defaultLocale": "de", "values": {"en": "Cards"}})).unwrap(),
        "Cards"
    );
    assert!(category_name(None).is_ok_and(|n| n == "Unnamed category"));
    assert_eq!(name(json!({"values": ["Cards"]})), Err(Refused::ArrayName));
}

#[test]
fn a_category_id_is_cut_in_utf16_units() {
    assert_eq!(category_id("catalog.category-cat_1").unwrap(), "cat_1");
    assert_eq!(category_id("catalog.category-").unwrap(), "");
    assert_eq!(category_id("short").unwrap(), "");
    assert_eq!(category_id("\u{e9}atalog.category-x").unwrap(), "x");
    assert_eq!(category_id("\u{1f600}talog.category-x").unwrap(), "x");
    assert_eq!(
        category_id("catalog.category\u{1f600}x"),
        Err(Refused::Surrogate)
    );
}

#[test]
fn measure_facts_plan_the_staging_steps() {
    let product = json!({
        "catalogItemId": "itm_1", "productId": "p1", "measureVersion": "v1",
        "unitLengthInches": 3.5, "unitWidthInches": 2.5, "unitHeightInches": 0.1, "unitWeightOunces": 1,
        "selectedOptions": [], "physicalFlags": ["rigid"], "stackBehavior": "stackable-thickness",
        "source": "profile", "confidence": "measured"
    });
    let part = json!({"catalogItemId": "itm_1", "partIndex": 0, "products": [product]});
    assert_eq!(
        plan(&fact(
            PART_RECORDED_EVENT,
            "catalog.product-measures-itm_1",
            part.clone()
        ))
        .unwrap(),
        vec![Step::Stage(js::stringify(&part))]
    );
    let completion = json!({
        "catalogItemId": "itm_1", "partCount": 1, "productCount": 1,
        "productsDigest": measures::digest(std::slice::from_ref(&product))
    });
    assert_eq!(
        plan(&fact(
            PUBLICATION_COMPLETED_EVENT,
            "catalog.product-measures-itm_1",
            completion
        ))
        .unwrap(),
        vec![Step::Complete {
            item: "itm_1".into(),
            part_count: 1
        }]
    );
    // The publication's identity is checked against the stream.
    let refusal = plan(&fact(
        PART_RECORDED_EVENT,
        "catalog.product-measures-itm_2",
        part,
    ))
    .unwrap_err();
    assert_eq!(refusal, Refused::Measures);
    assert!(refusal.quarantines());
    assert_eq!(
        plan(&fact(
            MEASURES_RESOLVED_EVENT,
            "x",
            json!({"catalogItemId": "itm_1", "products": {"p": 1}})
        ))
        .unwrap(),
        vec![Step::Purge, Step::Replace(s("itm_1"), "[]".into())]
    );
    assert_eq!(
        plan(&fact(
            MEASURES_RESOLVED_EVENT,
            "x",
            json!({"products": [1.0, -0.0]})
        ))
        .unwrap(),
        vec![Step::Purge, Step::Replace(None, "[1,0]".into())]
    );
}
