use super::*;
use crate::history::{
    Blueprint, Event, FieldValue, Item, ItemReference, ProductReference, References,
};
use crate::identity::{Alias, Identity, PUBLISHABLE, ReferenceEvent, Resolver, Template};
use crate::pages::Names;
use crate::sql::*;
use std::collections::HashMap;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "catalog.item-i_1";
const PROJECTION_TS: &str = include_str!("../../admin-projection.ts");
const IDENTITY_TS: &str = include_str!("../../display-identity.ts");
const RECOMPUTE_TS: &str = include_str!("../../display-identity-recompute.ts");
const POLICY_TS: &str = include_str!("../../display-alias-policy.ts");
const DOMAIN_TS: &str = include_str!("../../../domain/domain.ts");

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

fn planned(kind: &str, stream: &str, payload: Value) -> Result<Option<Action>, Stop> {
    plan(&fact(kind, stream, payload))
}

fn collation() -> Collation {
    Collation::new().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.subscription, format!("catalog.{PROJECTION}"));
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
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES.as_slice()));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Catalog declares a group that truncates the two page tables, and wraps the
/// handlers with the realtime patch and no source projection gate.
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
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-admin-catalog-item-projection",
      handlers: withCatalogAdminRealtimeInvalidation(buildCatalogAdminCatalogItemProjectionHandlers(deps.db), deps.db, {
        projectionName: "catalog-admin-catalog-item-projection",
        surface: "catalog-items",
      }),
    }),"#
    ));
}

/// A fact leaves its refresh only to one that folds the same history, and none to a
/// revision, which may give the item another language.
#[test]
fn an_item_fact_leaves_its_refresh_to_the_items_next() {
    let item = |change: &str| fact(&format!("catalog.catalog-item.{change}"), STREAM, json!({}));
    let refreshes = |fact: &Fact| matches!(plan(fact), Ok(Some(Action::Item { .. })));
    let changes = EVENT_TYPES
        .iter()
        .filter_map(|kind| kind.strip_prefix("catalog.catalog-item."));
    for change in changes.clone() {
        for next in changes.clone() {
            let (row, next) = (item(change), item(next));
            let revised = next.kind.ends_with(".metadata-revised");
            assert_eq!(
                repeats(&row, &next),
                refreshes(&row) && refreshes(&next) && !revised,
                "{} {}",
                row.kind,
                next.kind
            );
        }
    }
    for other in ["created", "aliases-resolved", "draft-removed"] {
        assert!(!repeats(&item(other), &item("tags-set")));
        assert!(!repeats(&item("tags-set"), &item(other)));
    }
    assert!(repeats(&item("metadata-revised"), &item("tags-set")));
    // A fact that stalls or is refused by itself takes nobody's work over.
    let array = fact("catalog.catalog-item.tags-set", STREAM, json!([]));
    assert!(!repeats(&item("tags-set"), &array));
    let elsewhere = fact(
        "catalog.catalog-item.tags-set",
        "catalog.itemx-1",
        json!({}),
    );
    assert!(!repeats(&elsewhere, &elsewhere));
}

/// The writes, and the reads this port binds and selects as the incumbent
/// does, are its text.
#[test]
fn the_statements_are_the_incumbent_text() {
    for (source, sql) in [
        (PROJECTION_TS, PARENT_SQL),
        (PROJECTION_TS, PAGE_VERSIONS_SQL),
        (PROJECTION_TS, DELETE_LIST_PAGES_SQL),
        (PROJECTION_TS, DELETE_DETAIL_PAGES_SQL),
        (PROJECTION_TS, REMOVE_LIST_PAGE_SQL),
        (PROJECTION_TS, REMOVE_DETAIL_PAGE_SQL),
        (PROJECTION_TS, LIST_UPSERT_SQL),
        (PROJECTION_TS, DETAIL_UPSERT_SQL),
        (PROJECTION_TS, BY_FIELD_SQL),
        (PROJECTION_TS, BY_BLUEPRINT_SQL),
        (PROJECTION_TS, BY_CATEGORY_SQL),
        (PROJECTION_TS, BY_REFERENCES_SQL),
        (PROJECTION_TS, RELATED_REFERENCES_SQL),
        (RECOMPUTE_TS, ENQUEUE_SQL),
        (RECOMPUTE_TS, ALL_ITEMS_SQL),
        (RECOMPUTE_TS, ITEMS_OF_BLUEPRINTS_SQL),
        (RECOMPUTE_TS, TEMPLATE_TARGETS_SQL),
        (IDENTITY_TS, PERSIST_IDENTITIES_SQL),
        (IDENTITY_TS, FIELD_KEYS_SQL),
    ] {
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    // The projection runs those thirteen and the five adapted reads below.
    let queries =
        PROJECTION_TS.matches("db.query(").count() + PROJECTION_TS.matches("db.query<").count();
    assert_eq!(queries, 13 + 5);
}

/// The reads this port selects as text are the incumbent's rows, in its
/// order; a change to one fails here.
#[test]
fn the_adapted_reads_have_these_originals() {
    let aliases = include_str!("../../../../alias-equivalence/read-model/queries.ts");
    let names =
        include_str!("../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts");
    let states = include_str!("../../../../alias-equivalence/domain/alias.ts");
    for (source, original) in [
        (
            PROJECTION_TS,
            "`SELECT * FROM catalog_items WHERE catalog_item_id = ANY($1)`",
        ),
        (
            PROJECTION_TS,
            r#"`SELECT event_id, event_type, payload, stream_version::integer AS stream_version
     FROM event_store_events
     WHERE stream_id = $1
       AND stream_version <= $2
     ORDER BY stream_version ASC`"#,
        ),
        (
            PROJECTION_TS,
            r#"`SELECT catalog_item_id, provider_key, external_key, selected_options, updated_at
     FROM catalog_external_product_references
     WHERE catalog_item_id = ANY($1)
     ORDER BY catalog_item_id ASC, provider_key ASC, external_key ASC`"#,
        ),
        (
            PROJECTION_TS,
            r#"`SELECT catalog_item_id, provider_key, external_key, updated_at
     FROM catalog_external_catalog_item_references
     WHERE catalog_item_id = ANY($1)
     ORDER BY catalog_item_id ASC, provider_key ASC, external_key ASC`"#,
        ),
        (
            PROJECTION_TS,
            r#"`SELECT reference_record_id, type_key, key, name, attributes, relationships, status
     FROM catalog_reference_records
     WHERE reference_record_id = ANY($1)`"#,
        ),
        (
            IDENTITY_TS,
            r#"`SELECT key,
       target_kind,
       target_id,
       priority,
       title_template,
       subtitle_template,
       required_field_keys
     FROM catalog_display_templates
     WHERE status = 'active'
     ORDER BY priority DESC, key ASC`"#,
        ),
        (
            IDENTITY_TS,
            r#"`SELECT substring(stream_id from length('catalog.reference-record-') + 1) AS reference_record_id,
            stream_version::integer AS stream_version,
            jsonb_build_object('type', event_type, 'data', payload) AS reference_event
     FROM event_store_events
     WHERE stream_id = ANY (
       SELECT 'catalog.reference-record-' || reference_id FROM unnest($1::text[]) AS reference_id
     )
     ORDER BY stream_id, stream_version`"#,
        ),
        (
            aliases,
            r#"     FROM catalog_item_aliases
     WHERE catalog_item_id = $1 AND review_status = ANY($2::text[])
     ORDER BY alias_type ASC, normalized_alias_text ASC`"#,
        ),
        (
            aliases,
            r#"     FROM catalog_reference_record_aliases
     WHERE reference_record_id = $1 AND review_status = ANY($2::text[])
     ORDER BY alias_type ASC, normalized_alias_text ASC`"#,
        ),
        (
            names,
            "`SELECT ${idColumn} AS id, ${nameColumn} AS name FROM ${table} WHERE ${idColumn} = ANY($1)`",
        ),
        (
            states,
            "CATALOG_ALIAS_PUBLISHABLE_REVIEW_STATES: readonly CatalogAliasReviewStateKey[] = [\n  \"accepted\",\n  \"auto-accepted\",\n];",
        ),
    ] {
        assert_eq!(source.matches(original).count(), 1, "{original}");
    }
    assert_eq!(PUBLISHABLE, ["accepted", "auto-accepted"]);
}

/// The rules this port wrote out again rather than copied.
#[test]
fn the_rules_are_the_incumbents() {
    for (source, line) in [
        (PROJECTION_TS, "const MAX_REFERENCE_EXPANSION_DEPTH = 4;"),
        (IDENTITY_TS, "const MAX_REFERENCE_EXPANSION_DEPTH = 4;"),
        (IDENTITY_TS, "const DISPLAY_IDENTITY_RESOLVER_VERSION = 3;"),
        (
            IDENTITY_TS,
            r#"const NO_TEMPLATE_MATCHED_TOKEN = "template";"#,
        ),
        (
            IDENTITY_TS,
            ".sort((left, right) => right.score - left.score || left.template.key.localeCompare(right.template.key));",
        ),
        (
            IDENTITY_TS,
            "(left, right) => left.depth - right.depth || left.typeKey.localeCompare(right.typeKey),",
        ),
        (
            RECOMPUTE_TS,
            "const ids = [...new Set(itemIds.map((itemId) => itemId.trim()).filter(Boolean))];",
        ),
        (
            PROJECTION_TS,
            "itemSourceVersion !== undefined && Number(page.source_stream_version) > itemSourceVersion;",
        ),
        (
            PROJECTION_TS,
            "if (state.id !== itemId || state.title === null) {",
        ),
        (
            POLICY_TS,
            "const normalizedOrder = left.normalizedAliasText.localeCompare(right.normalizedAliasText);",
        ),
        (
            DOMAIN_TS,
            "return [...fieldValues].sort((left, right) => left.fieldId.localeCompare(right.fieldId));",
        ),
    ] {
        assert_eq!(source.matches(line).count(), 1, "{line}");
    }
    // The history fold handles every event of the aggregate, or refuses it.
    let evolve = DOMAIN_TS
        .split_once("export const evolveCatalogItem: ")
        .unwrap()
        .1;
    let evolve = evolve.split_once("assertNever(").unwrap().0;
    let mut cases: Vec<&str> = evolve
        .split("case \"catalog.catalog-item.")
        .skip(1)
        .filter_map(|rest| Some(rest.split_once('"')?.0))
        .collect();
    cases.sort_unstable();
    assert_eq!(
        cases,
        [
            "aliases-resolved",
            "archived",
            "blueprint-assigned",
            "category-assigned",
            "category-removed",
            "created",
            "display-identity-resolved",
            "draft-removed",
            "external-catalog-item-reference-linked",
            "external-catalog-item-reference-unlinked",
            "external-product-reference-linked",
            "external-product-reference-unlinked",
            "field-value-cleared",
            "field-value-set",
            "gtin-linked",
            "gtin-unlinked",
            "image-fallback-cleared",
            "image-fallback-set",
            "image-urls-set",
            "metadata-revised",
            "product-asset-sets-set",
            "published",
            "retired",
            "tags-set",
        ]
    );
}

#[test]
fn only_its_types_are_subscribed_and_a_non_object_stalls() {
    assert_eq!(
        planned("catalog.catalog-item.gtin-linked", STREAM, json!({})),
        Ok(None)
    );
    for payload in [json!(null), json!([]), json!("x")] {
        assert_eq!(
            planned("catalog.catalog-item.published", STREAM, payload),
            Err(Stop::Data)
        );
    }
}

/// `enqueueItemAndRefreshFromEvent`'s last argument, handler by handler.
#[test]
fn item_facts_refresh_from_history_and_queue_as_the_incumbent_does() {
    for kind in EVENT_TYPES
        .into_iter()
        .filter(|kind| kind.starts_with("catalog.catalog-item."))
    {
        let handler = PROJECTION_TS
            .split_once(&format!("\"{kind}\": async (event) => {{\n"))
            .unwrap()
            .1;
        let handler = handler.split_once("\n    },").unwrap().0.trim();
        let expected = match handler {
            r#"await enqueueItemAndRefreshFromEvent(db, event, "catalog-item-changed");"# => {
                Some(true)
            }
            r#"await enqueueItemAndRefreshFromEvent(db, event, "catalog-item-changed", false);"# => {
                Some(false)
            }
            _ => None,
        };
        let action = planned(kind, STREAM, json!({ "itemId": "i_1", "title": "T" }));
        match (action.unwrap().unwrap(), expected) {
            (Action::Item { id, enqueue }, Some(expected)) => {
                assert_eq!((id.as_str(), enqueue), ("i_1", expected), "{kind}");
            }
            (Action::Created { .. }, None) => assert!(kind.ends_with("created")),
            (Action::Aliases(id), None) => {
                assert!(kind.ends_with("aliases-resolved"));
                assert_eq!(id, "i_1");
            }
            (Action::Removed(id), None) => {
                assert!(kind.ends_with("draft-removed"));
                assert_eq!(id, "i_1");
            }
            other => panic!("{kind}: {other:?}"),
        }
        if !kind.ends_with("created") {
            assert_eq!(
                planned(kind, "catalog.items-i_1", json!({})),
                Err(Stop::Poison),
                "{kind}"
            );
        }
    }
}

#[test]
fn dependency_facts_name_their_dependents() {
    let dependents = |kind: &str, stream: &str, payload: Value| match planned(kind, stream, payload)
    {
        Ok(Some(Action::Dependents(dependents, reason))) => (dependents, reason),
        other => panic!("{kind}: {other:?}"),
    };
    for change in ["revised", "published", "deprecated", "archived"] {
        assert_eq!(
            dependents(
                &format!("catalog.blueprint.{change}"),
                "catalog.blueprint-b",
                json!({})
            ),
            (Dependents::Blueprint("b".into()), BLUEPRINT_CHANGED)
        );
        assert_eq!(
            dependents(
                &format!("catalog.category.{change}"),
                "catalog.category-c\"",
                json!({ "categoryId": "other" })
            ),
            (Dependents::Category(r#"["c\""]"#.into()), CATEGORY_CHANGED)
        );
        assert_eq!(
            dependents(
                &format!("catalog.reference-record.{change}"),
                "catalog.reference-record-r",
                json!({})
            ),
            (Dependents::Reference(s("r")), REFERENCE_CHANGED)
        );
    }
    for change in ["configured", "activated", "deprecated", "archived"] {
        assert_eq!(
            dependents(
                &format!("catalog.field.{change}"),
                "catalog.field-f",
                json!({})
            ),
            (
                Dependents::Field(r#"[{"fieldId":"f"}]"#.into()),
                FIELD_CHANGED
            )
        );
    }
    assert_eq!(
        dependents(
            "catalog.reference-record.aliases-resolved",
            "catalog.reference-record-r",
            json!({})
        ),
        (Dependents::Reference(s("r")), ALIAS_RESOLVED)
    );
    // A creation reads its id from the payload, whatever the stream. An
    // absent one is null in an array and gone from an object.
    assert_eq!(
        dependents("catalog.category.created", "x", json!({ "categoryId": 7 })).0,
        Dependents::Category("[7]".into())
    );
    assert_eq!(
        dependents("catalog.category.created", "x", json!({})).0,
        Dependents::Category("[null]".into())
    );
    assert_eq!(
        dependents("catalog.field.created", "x", json!({ "fieldId": "f" })).0,
        Dependents::Field(r#"[{"fieldId":"f"}]"#.into())
    );
    assert_eq!(
        dependents("catalog.field.created", "x", json!({})).0,
        Dependents::Field("[{}]".into())
    );
    let created = "catalog.reference-record.created";
    assert_eq!(
        dependents(created, "x", json!({ "referenceRecordId": "r" })).0,
        Dependents::Reference(s("r"))
    );
    for absent in [json!({}), json!({ "referenceRecordId": null })] {
        assert_eq!(
            dependents(created, "x", absent).0,
            Dependents::Reference(None)
        );
    }
    assert_eq!(
        planned(created, "x", json!({ "referenceRecordId": 1 })),
        Err(Stop::Unported("referenceRecordId"))
    );
    for (kind, stream) in [
        ("catalog.blueprint.revised", "catalog.blueprints-b"),
        ("catalog.category.revised", "catalog.item-c"),
        ("catalog.field.archived", "catalog.fields-f"),
        ("catalog.reference-record.revised", "catalog.reference-r"),
    ] {
        assert_eq!(planned(kind, stream, json!({})), Err(Stop::Poison));
    }
    // A template names no stream it needs.
    for change in ["created", "revised", "published", "deprecated", "archived"] {
        assert_eq!(
            planned(
                &format!("catalog.display-template.{change}"),
                "x",
                json!({})
            ),
            Ok(Some(Action::Template {
                revised: change == "revised"
            }))
        );
    }
}

/// Every one has to be a Blueprint's for its items to be enough.
#[test]
fn a_template_is_for_the_items_of_its_blueprints_or_for_any() {
    let target = |kind: &str, id: Option<&str>| (Some(kind.to_owned()), id.map(str::to_owned));
    let [a, b] = ["bp_a", "bp_b"].map(|id| target("blueprint", Some(id)));
    for (targets, of) in [
        (vec![], None),
        (vec![a.clone()], Some(vec!["bp_a"])),
        (vec![b.clone(), a.clone()], Some(vec!["bp_b", "bp_a"])),
        (vec![a.clone(), a.clone()], Some(vec!["bp_a"])),
        (vec![a.clone(), target("global", None)], None),
        (vec![target("reference-record", Some("bp_a"))], None),
        (vec![a.clone(), target("blueprint", None)], None),
        (vec![target("blueprint", Some(""))], None),
        (vec![a, (None, None)], None),
    ] {
        let of = of.map(|of| of.into_iter().map(str::to_owned).collect());
        assert_eq!(blueprints(&targets), of, "{targets:?}");
    }
}

/// How the incumbent goes from a template's fact to its targets, and from those to the items.
#[test]
fn a_templates_targets_are_read_as_the_incumbent_reads_them() {
    for text in [
        "const blueprintIds = targets.flatMap((target) => (target.kind === \"blueprint\" && target.id ? [target.id] : []));\n  if (blueprintIds.length === 0 || blueprintIds.length < targets.length) {\n    return enqueueAllCatalogItemDisplayIdentityRecomputeWork(db, reason, source);",
        "[[...new Set(blueprintIds)]],",
        "[event.streamId, event.streamVersion, event.type === \"catalog.display-template.revised\" ? 2 : 1],",
    ] {
        assert_eq!(RECOMPUTE_TS.matches(text).count(), 1, "{text}");
    }
    let handled =
        "await enqueueDisplayTemplateEventRecomputeWork(db, event, sourceFromEvent(event));";
    assert_eq!(PROJECTION_TS.matches(handled).count(), 5);
}
#[test]
fn created_binds_the_parent_row() {
    type Created = (String, Vec<Option<String>>);
    let created = |payload: Value, stream: &str| -> Result<Created, Stop> {
        match planned("catalog.catalog-item.created", stream, payload)? {
            Some(Action::Created { id, parent }) => Ok((id, parent)),
            other => panic!("{other:?}"),
        }
    };
    let (id, parent) = created(
        json!({
            "itemId": " i_9 ",
            "languageCode": "EN-us",
            "title": { "defaultLocale": "fr", "values": { "fr": " T " } },
            "subtitle": { "values": { "en": "x" } },
            "description": 5,
        }),
        "anything",
    )
    .unwrap();
    assert_eq!(id, "i_9");
    assert_eq!(
        parent,
        [
            s("i_9"),
            s("en-US"),
            s(r#"{"defaultLocale":"fr","values":{"fr":" T "}}"#),
            s(" T "),
            // An object without both keys is `String(value)`.
            s(r#"{"defaultLocale":"en","values":{"en":"[object Object]"}}"#),
            s("[object Object]"),
            s(r#"{"defaultLocale":"en","values":{"en":"5"}}"#),
            s("5"),
            s(AT),
            s("4"),
        ]
    );
    // A blank or absent id is the stream's; a falsy subtitle is null; an
    // undefined title is the empty map.
    for item in [json!(" "), json!(3), Value::Null] {
        let (id, parent) = created(json!({ "itemId": item, "subtitle": "" }), STREAM).unwrap();
        assert_eq!(id, "i_1");
        let empty = s(r#"{"defaultLocale":"en","values":{}}"#);
        assert_eq!(parent[1], s("en"));
        assert_eq!(parent[2..4], [empty.clone(), s("")]);
        assert_eq!(parent[4..6], [None, None]);
        assert_eq!(parent[6..8], [empty, s("")]);
    }
    assert_eq!(created(json!({ "title": "T" }), "x"), Err(Stop::Poison));
    assert_eq!(
        created(json!({ "itemId": "i", "title": ["a"] }), "x"),
        Err(Stop::Unported("title"))
    );
}

#[test]
fn the_invalidation_is_the_wrappers_patch() {
    let kind = "catalog.field.created";
    let (key, topic, patch) = invalidation(&fact(kind, "catalog.field-f", json!({})));
    assert_eq!(key, "catalog-items:catalog.field-f");
    assert_eq!(topic, "catalog:admin:catalog-items");
    assert_eq!(
        patch,
        json!({
            "kind": "projection.patch",
            "context": "catalog",
            "projection": PROJECTION,
            "topics": ["catalog:admin:catalog-items"],
            "changes": [{
                "op": "summary",
                "entity": "catalog.adminProjection",
                "id": "catalog-items:catalog.field-f",
                "value": {
                    "surface": "catalog-items",
                    "id": "catalog.field-f",
                    "eventType": kind,
                },
            }],
        })
    );
    assert!(chase_sets_catalog_reference_data_runner::catalog_topic(
        &topic
    ));
    assert_eq!(
        invalidation(&fact(kind, "", json!({}))).0,
        format!("catalog-items:{kind}")
    );
}

fn events(facts: &[(&str, Value)]) -> Vec<Event> {
    (1..)
        .zip(facts)
        .map(|(version, (change, payload))| Event {
            id: format!("evt_{version}"),
            kind: format!("catalog.catalog-item.{change}"),
            payload: payload.clone(),
            version,
        })
        .collect()
}

fn folded(facts: &[(&str, Value)]) -> Result<(Item, References), Stop> {
    let history = events(facts);
    let version = i64::try_from(history.len()).unwrap();
    let last = format!("evt_{version}");
    history::item(&history, "i_1", &last, version, AT, collation())
}

fn creation() -> (&'static str, Value) {
    (
        "created",
        json!({ "itemId": "i_1", "title": " Title ", "subtitle": null, "description": "About" }),
    )
}

#[test]
fn a_history_folds_to_the_item_its_pages_show() {
    let field =
        |id: &str, value: Value| ("field-value-set", json!({ "fieldId": id, "value": value }));
    let category = |change, id: &str| (change, json!({ "categoryId": id }));
    let product = |provider: &str, external: &str, options: Value| {
        (
            "external-product-reference-linked",
            json!({ "providerKey": provider, "externalKey": external, "selectedOptions": options }),
        )
    };
    let (item, references) = folded(&[
        creation(),
        field("b", json!(1)),
        field("B", json!(2)),
        field("a", json!(3)),
        field("b", json!(4)),
        ("field-value-set", json!({ "fieldId": "c" })),
        ("field-value-cleared", json!({ "fieldId": "a" })),
        category("category-assigned", "c2"),
        category("category-assigned", "c1"),
        category("category-assigned", "c1"),
        category("category-assigned", "c3"),
        category("category-removed", "c2"),
        ("tags-set", json!({ "tags": ["t"] })),
        ("image-urls-set", json!({ "imageUrls": ["u"] })),
        ("product-asset-sets-set", json!({ "productAssetSets": [1] })),
        ("image-fallback-set", json!({ "imageFallback": { "k": 1 } })),
        product("Prov", " X2 ", json!([])),
        product(
            "prov",
            "x1",
            json!([
                { "dimensionId": "z", "optionId": "1" },
                { "dimensionId": " a ", "optionId": "2" },
                { "dimensionId": "", "optionId": "3" },
            ]),
        ),
        (
            "external-catalog-item-reference-linked",
            json!({ "providerKey": "p", "externalKey": "y" }),
        ),
        ("aliases-resolved", json!({})),
        ("gtin-linked", json!({})),
        ("published", json!({ "blueprintId": "bp" })),
        ("retired", json!({})),
    ])
    .unwrap();
    let held: Vec<(&str, Option<Value>)> = item
        .fields
        .iter()
        .map(|entry| (entry.field.as_str(), entry.value.clone()))
        .collect();
    assert_eq!(
        held,
        [("b", Some(json!(4))), ("B", Some(json!(2))), ("c", None)]
    );
    // The incumbent's fold keeps a repeated category.
    assert_eq!(item.categories, ["c1", "c1", "c3"]);
    assert_eq!(item.title, "Title");
    assert_eq!(
        item.title_i18n,
        json!({ "defaultLocale": "en", "values": { "en": "Title" } })
    );
    assert_eq!((&item.subtitle_i18n, &item.subtitle), (&Value::Null, &None));
    assert_eq!(item.description, "About");
    // A creation with no language leaves it undefined, which binds NULL.
    assert_eq!(item.language, None);
    assert_eq!(item.blueprint, Blueprint::Id("bp".into()));
    assert_eq!(item.status, "archived");
    assert_eq!(item.tags, json!(["t"]));
    assert_eq!(item.image_urls, json!(["u"]));
    assert_eq!(item.product_asset_sets, json!([1]));
    assert_eq!(item.image_fallback, json!({ "k": 1 }));
    assert_eq!((item.updated_at.as_str(), item.version), (AT, 23));
    let product = |external: &str, options: Value| ProductReference {
        provider: "prov".into(),
        external: external.into(),
        options,
        updated_at: AT.into(),
    };
    assert_eq!(
        references,
        References {
            products: vec![
                product(
                    "x1",
                    json!([
                        { "dimensionId": "a", "optionId": "2" },
                        { "dimensionId": "z", "optionId": "1" },
                    ]),
                ),
                product("x2", json!([])),
            ],
            items: vec![ItemReference {
                provider: "p".into(),
                external: "y".into(),
                updated_at: AT.into(),
            }],
        }
    );
}

#[test]
fn an_incomplete_or_illegal_history_is_poison() {
    let history = events(&[creation(), ("tags-set", json!({}))]);
    let read = |history: &[Event], id: &str, event: &str, version: i64| {
        history::item(history, id, event, version, AT, collation()).map(drop)
    };
    assert_eq!(read(&history, "i_1", "evt_2", 2), Ok(()));
    // A gap, another last event, another item, and a stream with no creation.
    assert_eq!(read(&history[..1], "i_1", "evt_1", 2), Err(Stop::Poison));
    assert_eq!(read(&history[1..], "i_1", "evt_2", 1), Err(Stop::Poison));
    assert_eq!(read(&history, "i_1", "evt_9", 2), Err(Stop::Poison));
    assert_eq!(read(&history, "i_2", "evt_2", 2), Err(Stop::Poison));
    let linked = |provider: &str| {
        (
            "external-catalog-item-reference-linked",
            json!({ "providerKey": provider, "externalKey": "x" }),
        )
    };
    for facts in [
        vec![("tags-set", json!({ "tags": [] }))],
        vec![("created", json!({ "itemId": "i_1", "title": null }))],
        vec![creation(), ("unknown", json!({}))],
        vec![(
            "created",
            json!({ "itemId": "i_1", "title": "T", "languageCode": 5 }),
        )],
        vec![
            creation(),
            (
                "external-product-reference-linked",
                json!({ "providerKey": "p", "externalKey": "x" }),
            ),
        ],
        vec![creation(), linked(" ")],
        // The unnormalized key does not replace the stored one, so the
        // normalized pair repeats.
        vec![creation(), linked("P"), linked("P")],
    ] {
        assert_eq!(folded(&facts).map(drop), Err(Stop::Poison), "{facts:?}");
    }
    for (name, change) in [
        ("blueprintId", "published"),
        ("fieldId", "field-value-set"),
        ("categoryId", "category-assigned"),
    ] {
        let mut payload = json!({});
        payload[name] = json!(5);
        assert_eq!(
            folded(&[creation(), (change, payload)]).map(drop),
            Err(Stop::Unported(name))
        );
    }
    assert_eq!(
        folded(&[creation(), ("tags-set", json!([]))]).map(drop),
        Err(Stop::Data)
    );
}

fn text(row: &Value, name: &str) -> String {
    row[name].as_str().unwrap_or_default().to_owned()
}

fn optional(row: &Value, name: &str) -> Option<String> {
    row[name].as_str().map(str::to_owned)
}

fn aliases(fixture: &Value, name: &str, target: &str) -> HashMap<String, Alias> {
    let mut candidates: HashMap<String, Vec<Alias>> = HashMap::new();
    for row in array(&fixture[name]) {
        assert!(PUBLISHABLE.contains(&text(row, "review_status").as_str()));
        candidates
            .entry(text(row, target))
            .or_default()
            .push(Alias {
                text: text(row, "alias_text"),
                normalized: text(row, "normalized_alias_text"),
                language: text(row, "alias_language_code"),
                kind: text(row, "alias_type"),
                confidence: text(row, "confidence"),
            });
    }
    candidates
        .into_iter()
        .filter_map(|(id, found)| Some((id, identity::select_alias(found, collation())?)))
        .collect()
}

/// A row of the shared fixture as this port reads it from the item table.
fn fixture_item(row: &Value) -> Item {
    Item {
        id: text(row, "catalog_item_id"),
        language: optional(row, "language_code"),
        title_i18n: Value::Null,
        title: text(row, "title"),
        subtitle_i18n: Value::Null,
        subtitle: optional(row, "subtitle"),
        description_i18n: Value::Null,
        description: String::new(),
        blueprint: optional(row, "blueprint_id").map_or(Blueprint::Null, Blueprint::Id),
        status: "active".into(),
        fields: history::fields(&row["field_values"]).unwrap(),
        categories: strings(&row["category_ids"]),
        tags: Value::Null,
        image_urls: Value::Null,
        product_asset_sets: Value::Null,
        image_fallback: Value::Null,
        updated_at: AT.into(),
        version: 1,
    }
}

/// The TypeScript resolver resolves the same fixture to the same identities
/// (display-identity-native-parity.test.ts).
#[test]
fn the_shared_fixture_resolves_to_the_incumbents_identities() {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../display-identity-native-parity.fixture.json"
    ))
    .unwrap();
    let definitions: HashMap<String, String> = array(&fixture["fields"])
        .iter()
        .map(|row| (text(row, "field_id"), text(row, "key")))
        .collect();
    let templates: Vec<Template> = array(&fixture["templates"])
        .iter()
        .map(|row| Template {
            key: text(row, "key"),
            target_kind: text(row, "target_kind"),
            target_id: optional(row, "target_id"),
            priority: i32::try_from(row["priority"].as_i64().unwrap()).unwrap(),
            title: text(row, "title_template"),
            subtitle: optional(row, "subtitle_template"),
            required: row["required_field_keys"].clone(),
        })
        .collect();
    let events: Vec<ReferenceEvent> = array(&fixture["references"])
        .iter()
        .map(|row| ReferenceEvent {
            record: text(row, "reference_record_id"),
            version: row["stream_version"].as_i64().unwrap(),
            kind: text(&row["reference_event"], "type"),
            payload: row["reference_event"]["data"].clone(),
        })
        .collect();
    let records = identity::records(&events)
        .unwrap()
        .into_iter()
        .map(|record| (record.id.clone(), record))
        .collect();
    let reference_aliases = aliases(&fixture, "referenceAliases", "reference_record_id");
    let item_aliases = aliases(&fixture, "itemAliases", "catalog_item_id");
    let resolver = Resolver {
        definitions: &definitions,
        templates: &templates,
        records: &records,
        reference_aliases: &reference_aliases,
        collation: collation(),
    };
    let (items, expected) = (array(&fixture["items"]), array(&fixture["expected"]));
    assert_eq!(items.len(), expected.len());
    assert!(!items.is_empty());
    for (row, expected) in items.iter().zip(expected) {
        let item = fixture_item(row);
        let found = resolver
            .identity(&item, item_aliases.get(&item.id))
            .unwrap();
        // Its own alias and those of the records it names are shown in every language.
        let elsewhere = Item {
            language: s("ja"),
            ..fixture_item(row)
        };
        let shown = resolver
            .identity(&elsewhere, item_aliases.get(&item.id))
            .unwrap();
        assert_eq!(
            (&shown.title, &shown.subtitle),
            (&found.title, &found.subtitle)
        );
        let (key, kind, target) = match found.template {
            Some((key, kind, target)) => (Some(key), Some(kind), target),
            None => (None, None, None),
        };
        let found = json!({
            "catalogItemId": item.id,
            "languageCode": found.language,
            "title": found.title,
            "subtitle": found.subtitle,
            "templateKey": key,
            "templateTargetKind": kind,
            "templateTargetId": target,
            "resolverVersion": identity::RESOLVER_VERSION,
            "resolutionStatus": found.status,
            "missingTokens": found.missing,
            "hash": found.hash,
        });
        assert_eq!(&found, expected);
    }
    let own: Vec<String> = items
        .iter()
        .map(|row| {
            identity::own(&fixture_item(row), None, collation())
                .unwrap()
                .hash
        })
        .collect();
    assert_eq!(json!(own), fixture["ownHashes"]);
}

#[test]
fn a_reference_history_the_domain_refuses_is_poison() {
    let event = |version: i64, change: &str, payload: Value| ReferenceEvent {
        record: "r".into(),
        version,
        kind: format!("catalog.reference-record.{change}"),
        payload,
    };
    let created = || {
        event(
            1,
            "created",
            json!({ "referenceRecordId": "r", "typeKey": "t", "key": "k", "name": { "values": { "en": "N" } } }),
        )
    };
    let folded = identity::records(&[created()]).unwrap();
    assert_eq!((folded.len(), folded[0].name.as_str()), (1, "N"));
    for history in [
        vec![event(1, "published", json!({}))],
        vec![created(), event(3, "published", json!({}))],
        vec![created(), event(2, "archived", json!({}))],
        vec![created(), event(2, "deprecated", json!({}))],
        vec![created(), event(2, "aliases-resolved", json!({}))],
        vec![created(), event(2, "unknown", json!({}))],
        vec![event(1, "created", json!({ "referenceRecordId": "other" }))],
        vec![event(
            1,
            "created",
            json!({ "referenceRecordId": "r", "typeKey": "t" }),
        )],
        vec![
            created(),
            event(
                2,
                "revised",
                json!({ "typeKey": "t", "key": "k", "name": { "values": {} }, "relationships": [null] }),
            ),
        ],
    ] {
        assert_eq!(identity::records(&history), Err(Stop::Poison));
    }
}

fn record(id: &str, relationships: Value) -> pages::Record {
    pages::Record {
        id: id.into(),
        type_key: "t".into(),
        key: "k".into(),
        name: "N".into(),
        attributes: json!({ "n": 1 }),
        relationships,
        status: "active".into(),
    }
}

#[test]
fn the_pages_bind_the_incumbents_columns() {
    let row = json!({
        "catalog_item_id": "i",
        "language_code": "en",
        "title": "T",
        "blueprint_id": "bp",
        "field_values": [
            { "fieldId": "f_ref", "value": { "referenceId": "", "reference_record_id": "r1" } },
            { "fieldId": "f_none" },
        ],
        "category_ids": ["c1", "c2"],
    });
    let item = Item {
        title_i18n: json!({ "values": { "en": "T" }, "defaultLocale": "en" }),
        tags: json!(["a", 5, "b"]),
        ..fixture_item(&row)
    };
    let identity = Identity {
        language: "en".into(),
        title: "Shown".into(),
        subtitle: None,
        template: Some(("key".into(), "global".into(), None)),
        hash: "h".into(),
        status: "resolved",
        missing: vec!["x\"".into()],
    };
    let width = |sql: &str| {
        let list = sql.split_once("AS input(").unwrap().1;
        list.split_once(')').unwrap().0.split(',').count()
    };
    let one = |id: &str, name: &str| HashMap::from([(id.to_owned(), name.to_owned())]);
    let names = Names {
        blueprints: one("bp", "Card"),
        fields: one("f_ref", "Set"),
        categories: one("c1", "Cards"),
    };
    let list = pages::list(&item, &identity, &names);
    assert_eq!(list.len(), width(LIST_UPSERT_SQL));
    assert_eq!(list[3], s("Shown"));
    assert_eq!(
        list[9..11],
        [s("bp"), s(r#"{"blueprintId":"bp","name":"Card"}"#)]
    );
    assert_eq!(list[12], s(r#"["a","b"]"#));
    // The list shows no blueprint without a name; the detail shows its id.
    let bare = pages::list(&item, &identity, &Names::default());
    assert_eq!(bare[9..11], [s("bp"), None]);

    let related = |ids: &[&str]| -> Value {
        ids.iter()
            .map(|id| json!({ "relationshipType": "next", "referenceId": id, "other": 1 }))
            .collect()
    };
    let records: HashMap<String, pages::Record> = [
        record("r1", related(&["r2", "r_none"])),
        record("r2", related(&["r1", "r3"])),
        record("r3", related(&["r4"])),
        record("r4", related(&["r5"])),
        record("r5", related(&["r6"])),
        record("r6", related(&[])),
    ]
    .into_iter()
    .map(|record| (record.id.clone(), record))
    .collect();
    let references = References {
        products: vec![ProductReference {
            provider: "p".into(),
            external: "x".into(),
            options: json!({}),
            updated_at: AT.into(),
        }],
        items: vec![ItemReference {
            provider: "p".into(),
            external: "y".into(),
            updated_at: AT.into(),
        }],
    };
    let detail = pages::detail(&item, &identity, &names, &references, &records);
    assert_eq!(detail.len(), width(DETAIL_UPSERT_SQL));
    let json = |column: usize| -> Value {
        serde_json::from_str(detail[column].as_deref().unwrap()).unwrap()
    };
    let fields = json(14);
    assert_eq!(fields[0]["fieldName"], json!("Set"));
    assert_eq!(
        fields[1],
        json!({ "fieldId": "f_none", "fieldName": "f_none", "reference": null })
    );
    // r1 is not entered again below r2, and r6 is beyond the depth.
    let next = |reference: &Value, at: usize| reference["relationships"][at].clone();
    let end = |id: &str| json!({ "relationshipType": "next", "referenceId": id });
    let r1 = &fields[0]["reference"];
    assert_eq!(next(r1, 1), end("r_none"));
    let r2 = next(r1, 0)["reference"].clone();
    assert_eq!(next(&r2, 0), end("r1"));
    let r3 = next(&r2, 1)["reference"].clone();
    let r5 = next(&next(&r3, 0)["reference"], 0)["reference"].clone();
    assert_eq!(r5["referenceId"], json!("r5"));
    assert_eq!(next(&r5, 0), end("r6"));
    // A category without a name shows its id.
    assert_eq!(
        json(15),
        json!([{ "categoryId": "c1", "name": "Cards" }, { "categoryId": "c2", "name": "c2" }])
    );
    assert_eq!(
        json(16),
        json!([{ "providerKey": "p", "externalKey": "y", "updatedAt": AT }])
    );
    assert_eq!(
        json(17),
        json!([{ "providerKey": "p", "externalKey": "x", "selectedOptions": [], "updatedAt": AT }])
    );
    assert_eq!((json(19), json(20)), (json!([]), json!([])));
    assert_eq!(detail[21], None);
    assert_eq!(detail[23], s("1"));
    let bare = pages::detail(&item, &identity, &Names::default(), &references, &records);
    assert_eq!(bare[12], s(r#"{"blueprintId":"bp","name":"bp"}"#));

    let stored = pages::identity(&item, &identity);
    assert_eq!(stored.len(), width(PERSIST_IDENTITIES_SQL));
    assert_eq!(stored[8], s("3"));
    assert_eq!(stored[11], s(r#"["x\""]"#));
}

#[test]
fn a_null_relationship_of_a_projected_record_is_poison() {
    let related = |relationships: Value| record("r", relationships).related();
    assert_eq!(
        related(json!([{ "referenceId": "a" }, { "referenceId": 5 }, 7])),
        Ok(vec!["a".to_owned()])
    );
    assert_eq!(related(json!([null])), Err(Stop::Poison));
    assert_eq!(related(json!({ "a": 1 })), Ok(vec![]));
}

/// The two `referenceIdFromValue`s differ on an empty or malformed id.
#[test]
fn the_pages_and_the_resolver_read_a_reference_id_differently() {
    let both = |id: Value| json!({ "referenceId": id, "reference_record_id": "b" });
    for (value, page, resolver) in [
        (json!({ "referenceId": "a" }), Some("a"), Some("a")),
        (both(json!("")), Some("b"), None),
        (both(json!(5)), Some("b"), None),
        (both(Value::Null), Some("b"), Some("b")),
        (json!(["a"]), None, None),
        (json!("a"), None, None),
    ] {
        assert_eq!(pages::reference_id(Some(&value)), page, "{value}");
        assert_eq!(identity::reference_id(Some(&value)), resolver, "{value}");
    }
    let entry = FieldValue::read(&json!({ "fieldId": "f", "value": null })).unwrap();
    assert_eq!(entry.value, Some(Value::Null));
}

/// node's order for the keys these pages sort, which plain bytes do not give.
#[test]
fn the_collation_is_the_workers() {
    let mut keys = ["b", "B", "a-b", "ab", "\u{c9}", "e", "a b", "_a", "10", "9"];
    keys.sort_by(|left, right| collation().compare(left, right));
    assert_eq!(
        keys,
        ["_a", "10", "9", "a b", "a-b", "ab", "b", "B", "e", "\u{c9}"]
    );
}

/// A comparator that is no total order neither panics nor reorders equals.
#[test]
fn the_stable_sort_keeps_the_order_of_equals() {
    let mut items = vec![(1, 'a'), (0, 'b'), (1, 'c'), (0, 'd')];
    stable_sort(&mut items, |left, right| left.0.cmp(&right.0));
    assert_eq!(items, [(0, 'b'), (0, 'd'), (1, 'a'), (1, 'c')]);
    stable_sort(&mut items, |_, _| Ordering::Greater);
    assert_eq!(items.len(), 4);
}
