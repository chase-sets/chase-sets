use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn steps(kind: &str, stream: &str, data: Value) -> Vec<Step> {
    plan(&fact(kind, stream, data)).unwrap().unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Run(Statement { sql, values })
}

const ITEM: &str = "catalog.item-ci_1";
const CATEGORY: &str = "catalog.category-cat_1";
const REFERENCE: &str = "catalog.reference-record-ref_1";

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v8"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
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
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Pricing declares a replay-only group over the six tables, with no revision
/// of its own, and composes the two handler sets this port follows.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("          \"catalog.pricing-catalog-input-projection\": () => ({\n            ...buildPricingCatalogInputProjectionHandlers(services.db),\n            ...buildPricingPriceSignalCatalogProjectionHandlers(services.db),\n          }),\n")
            .count(),
        1
    );
}

/// The bind list that follows a statement's text in `source`, without
/// whitespace, for each place the statement appears.
fn bind_lists(source: &str, sql: &str) -> Vec<String> {
    let quoted = format!("`{sql}`,");
    source
        .match_indices(&quoted)
        .map(|(at, _)| {
            let rest = &source[at + quoted.len()..];
            let end = rest.find(");").unwrap();
            rest[..end].chars().filter(|c| !c.is_whitespace()).collect()
        })
        .collect()
}

/// The incumbent's handlers: each statement's text, the order of its binds
/// and which handler issues it.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let start = source
        .find("async function refreshItemProductLine")
        .unwrap();
    let end = source
        .find("async function markPricingInventoryHoldTerminal")
        .unwrap();
    let inputs = &source[start..end];
    let signals = include_str!("../../../../../price-signals/integrations/catalog/projection.ts");
    let item = "extractIdFromStreamId(event.streamId,\"catalog.item-\")";
    for (text, sql, binds) in [
        (
            inputs,
            ITEM_REFRESH,
            vec!["[catalogItemId,recordedAt],".to_owned()],
        ),
        (
            inputs,
            REFRESH,
            vec!["[referenceId,recordedAt],".to_owned()],
        ),
        (
            inputs,
            REFERENCE_UPSERT,
            vec!["[referenceId,data.typeKey,resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),JSON.stringify(Array.isArray(data.relationships)?data.relationships:[]),event.timing.recordedAt,event.streamVersion,],".to_owned()],
        ),
        (
            inputs,
            REFERENCE_STATUS,
            vec!["[referenceId,status,event.timing.recordedAt,event.streamVersion],".to_owned()],
        ),
        (
            inputs,
            REFERENCE_INPUT,
            vec!["[catalogItemId,fieldId,referenceId,recordedAt,streamVersion],".to_owned()],
        ),
        (
            inputs,
            CATEGORY_STATUS,
            vec!["[extractIdFromStreamId(event.streamId,\"catalog.category-\"),status,event.timing.recordedAt,event.streamVersion,],".to_owned()],
        ),
        (
            inputs,
            CATEGORY_CREATE,
            vec!["[data.categoryId,resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),event.timing.recordedAt,event.streamVersion,],".to_owned()],
        ),
        (
            inputs,
            CATEGORY_REVISE,
            vec!["[extractIdFromStreamId(event.streamId,\"catalog.category-\"),resolveLocalizedTextMap(coerceLocalizedTextMap(data.name)),event.timing.recordedAt,event.streamVersion,],".to_owned()],
        ),
        (
            inputs,
            ITEM_CREATE,
            vec!["[data.itemId,data.languageCode??\"en\",titleText,subtitleText,slug,event.timing.recordedAt],".to_owned()],
        ),
        (
            inputs,
            ITEM_IDENTITY,
            vec!["[data.catalogItemId,data.languageCode??\"en\",data.title,subtitleText,slug,event.timing.recordedAt],".to_owned()],
        ),
        (
            inputs,
            ITEM_PUBLISH,
            vec![format!("[{item},event.timing.recordedAt],")],
        ),
        (
            inputs,
            ITEM_RETIRE,
            vec![format!("[{item},event.timing.recordedAt],"); 2],
        ),
        (
            inputs,
            CATEGORY_ASSIGN,
            vec![format!("[{item},data.categoryId,event.timing.recordedAt],")],
        ),
        (
            inputs,
            CATEGORY_REMOVE,
            vec![format!("[{item},data.categoryId,event.timing.recordedAt],")],
        ),
        (
            signals,
            EXTERNAL_ITEM_LINK,
            vec!["[data.providerKey,data.externalKey,catalogItemId,event.timing.recordedAt],".to_owned()],
        ),
        (
            signals,
            EXTERNAL_ITEM_UNLINK,
            vec!["[data.providerKey,data.externalKey],".to_owned()],
        ),
        (
            signals,
            EXTERNAL_PRODUCT_LINK,
            vec!["[data.providerKey,data.externalKey,catalogItemId,derivePricingCatalogProductKey(catalogItemId,selectedOptions),JSON.stringify(selectedOptions),event.timing.recordedAt,],".to_owned()],
        ),
        (
            signals,
            EXTERNAL_PRODUCT_UNLINK,
            vec!["[data.providerKey,data.externalKey],".to_owned()],
        ),
    ] {
        assert_eq!(bind_lists(text, sql), binds, "{sql}");
    }
    // Which handler issues which status, and that each reference write is
    // followed by the product line refresh for its scope.
    for wiring in [
        "\"catalog.category.published\": categoryStatus(\"active\"),",
        "\"catalog.category.deprecated\": categoryStatus(\"deprecated\"),",
        "\"catalog.category.archived\": categoryStatus(\"archived\"),",
        "\"catalog.reference-record.published\": referenceStatus(\"active\"),",
        "\"catalog.reference-record.deprecated\": referenceStatus(\"deprecated\"),",
        "\"catalog.reference-record.archived\": referenceStatus(\"archived\"),",
        "await refreshProductLineInputs(db, event.timing.recordedAt, referenceId);\n}\n\nexport function",
        "    );\n      await refreshProductLineInputs(db, event.timing.recordedAt, referenceId);\n    };",
        "    );\n    await refreshItemProductLine(db, recordedAt, catalogItemId);\n  };",
        "await setReferenceInput(catalogItemId, data.fieldId, null, event.timing.recordedAt, event.streamVersion);",
        "        referenceIdFromValue(data.value),\n",
        "  const referenceId = data.referenceRecordId ?? extractIdFromStreamId(event.streamId, \"catalog.reference-record-\");",
        "      const subtitleText = data.subtitle?.trim() || null;\n      const slug = createPricingCatalogItemSlug([data.title, subtitleText], data.catalogItemId);",
        "      const slug = createPricingCatalogItemSlug([titleText, subtitleText], data.itemId);",
    ] {
        assert_eq!(inputs.matches(wiring).count(), 1, "{wiring}");
    }
    assert_eq!(
        signals
            .matches(
                "const catalogItemId = extractIdFromStreamId(event.streamId, ITEM_STREAM_PREFIX);"
            )
            .count(),
        2
    );
}

#[test]
fn categories_write_their_input_rows() {
    let name = json!({"defaultLocale": "en", "values": {"en": " Pok\u{e9}mon ", "ja-jp": "x"}});
    assert_eq!(
        steps(
            CATEGORY_CREATED,
            CATEGORY,
            json!({"categoryId": "cat_1", "name": name})
        ),
        [run(
            CATEGORY_CREATE,
            vec![s("cat_1"), s("Pok\u{e9}mon"), s(AT), s("2")]
        )]
    );
    // A number binds as its text; a missing name is empty text.
    assert_eq!(
        steps(CATEGORY_CREATED, CATEGORY, json!({"categoryId": 7})),
        [run(CATEGORY_CREATE, vec![s("7"), s(""), s(AT), s("2")])]
    );
    assert_eq!(
        steps(CATEGORY_REVISED, CATEGORY, json!({"name": "Magic"})),
        [run(
            CATEGORY_REVISE,
            vec![s("cat_1"), s("Magic"), s(AT), s("2")]
        )]
    );
    for (kind, status) in [
        (CATEGORY_PUBLISHED, "active"),
        (CATEGORY_DEPRECATED, "deprecated"),
        (CATEGORY_ARCHIVED, "archived"),
    ] {
        assert_eq!(
            steps(kind, CATEGORY, json!({})),
            [run(
                CATEGORY_STATUS,
                vec![s("cat_1"), s(status), s(AT), s("2")]
            )]
        );
    }
    // The stream lacks the prefix, and a locale key normalizeLocaleCode refuses.
    assert_eq!(
        steps(CATEGORY_REVISED, ITEM, json!({"name": "x"})),
        [Step::Throw("streamId")]
    );
    assert_eq!(
        steps(
            CATEGORY_CREATED,
            CATEGORY,
            json!({"categoryId": "c", "name": {"values": {"jp": "x"}}})
        ),
        [Step::Throw("name")]
    );
    assert_eq!(
        steps(
            CATEGORY_CREATED,
            CATEGORY,
            json!({"categoryId": "c", "name": {"values": {"\u{212a}k": "x"}}})
        ),
        [Step::Stall("name")]
    );
    assert_eq!(
        steps(
            CATEGORY_CREATED,
            CATEGORY,
            json!({"categoryId": ["c"], "name": "x"})
        ),
        [Step::Stall("categoryId")]
    );
}

#[test]
fn a_created_item_writes_its_text_and_slug() {
    let created = |extra: Value| {
        let mut data = json!({"itemId": "ci_1", "title": " Charizard ex "});
        for (k, v) in extra.as_object().unwrap() {
            data[k] = v.clone();
        }
        steps(ITEM_CREATED, ITEM, data)
    };
    let slug = |title: &str, subtitle: &str| slug::item(&[title, subtitle], "ci_1");
    assert_eq!(
        created(json!({})),
        [run(
            ITEM_CREATE,
            vec![
                s("ci_1"),
                s("en"),
                s("Charizard ex"),
                None,
                Some(slug("Charizard ex", "")),
                s(AT)
            ]
        )]
    );
    assert_eq!(
        created(json!({"languageCode": "ja", "subtitle": {"values": {"en": "Holo"}}})),
        [run(
            ITEM_CREATE,
            vec![
                s("ci_1"),
                s("ja"),
                s("Charizard ex"),
                s("Holo"),
                Some(slug("Charizard ex", "Holo")),
                s(AT)
            ]
        )]
    );
    // A subtitle with no English text is NULL.
    assert_eq!(
        created(json!({"subtitle": {"values": {"fr": "x"}}}))[0],
        run(
            ITEM_CREATE,
            vec![
                s("ci_1"),
                s("en"),
                s("Charizard ex"),
                None,
                Some(slug("Charizard ex", "")),
                s(AT)
            ]
        )
    );
    // createSlugBase reads the id's `normalize`; a throw wins over a stall.
    for id in [json!(null), json!(5), json!({})] {
        assert_eq!(created(json!({"itemId": id})), [Step::Throw("itemId")]);
    }
    assert_eq!(
        created(json!({"itemId": 5, "languageCode": ["en"]})),
        [Step::Throw("itemId")]
    );
    assert_eq!(
        created(json!({"languageCode": ["en"]})),
        [Step::Stall("languageCode")]
    );
    assert_eq!(
        created(json!({"title": {"values": {"en-": "x"}}})),
        [Step::Throw("title")]
    );
}

#[test]
fn a_display_identity_updates_the_item() {
    let identity = |data: Value| steps(DISPLAY_IDENTITY, ITEM, data);
    assert_eq!(
        identity(
            json!({"catalogItemId": "ci_2", "title": "Pikachu", "subtitle": "  ", "languageCode": "en"})
        ),
        [run(
            ITEM_IDENTITY,
            vec![
                s("ci_2"),
                s("en"),
                s("Pikachu"),
                None,
                Some(slug::item(&["Pikachu", ""], "ci_2")),
                s(AT)
            ]
        )]
    );
    // A missing title binds NULL and drops out of the slug.
    assert_eq!(
        identity(json!({"catalogItemId": "ci_2", "subtitle": " Promo "})),
        [run(
            ITEM_IDENTITY,
            vec![
                s("ci_2"),
                s("en"),
                None,
                s("Promo"),
                Some(slug::item(&["", "Promo"], "ci_2")),
                s(AT)
            ]
        )]
    );
    // `subtitle?.trim` throws on a non-string; so does the id's slug.
    for subtitle in [json!(1), json!(true), json!([]), json!({})] {
        assert_eq!(
            identity(json!({"catalogItemId": "ci_2", "title": "x", "subtitle": subtitle})),
            [Step::Throw("subtitle")]
        );
    }
    assert_eq!(
        identity(json!({"catalogItemId": 2, "title": {}})),
        [Step::Throw("catalogItemId")]
    );
    for title in [json!(1), json!(false), json!(["a"]), json!({})] {
        assert_eq!(
            identity(json!({"catalogItemId": "ci_2", "title": title})),
            [Step::Stall("title")]
        );
    }
}

#[test]
fn field_values_write_a_reference_input_then_refresh_the_item() {
    let refresh = run(ITEM_REFRESH, vec![s("ci_1"), s(AT)]);
    for (value, reference) in [
        (json!({"referenceId": "ref_9"}), s("ref_9")),
        (json!({"reference_record_id": "ref_8"}), s("ref_8")),
        (
            json!({"referenceId": null, "reference_record_id": "ref_8"}),
            s("ref_8"),
        ),
        (
            json!({"referenceId": 3, "reference_record_id": "ref_8"}),
            None,
        ),
        (json!({"referenceId": ""}), None),
        (json!("ref_9"), None),
        (json!(["ref_9"]), None),
    ] {
        assert_eq!(
            steps(
                FIELD_VALUE_SET,
                ITEM,
                json!({"fieldId": "set", "value": value})
            ),
            [
                run(
                    REFERENCE_INPUT,
                    vec![s("ci_1"), s("set"), reference, s(AT), s("2")]
                ),
                refresh.clone(),
            ],
            "{value}"
        );
    }
    assert_eq!(
        steps(
            FIELD_VALUE_CLEARED,
            ITEM,
            json!({"fieldId": "set", "value": {"referenceId": "x"}})
        ),
        [
            run(
                REFERENCE_INPUT,
                vec![s("ci_1"), s("set"), None, s(AT), s("2")]
            ),
            refresh.clone(),
        ]
    );
    assert_eq!(
        steps(
            FIELD_VALUE_SET,
            "catalog.items-ci_1",
            json!({"fieldId": "set"})
        ),
        [Step::Throw("streamId")]
    );
}

#[test]
fn item_status_and_categories_update_the_item() {
    assert_eq!(
        steps(ITEM_PUBLISHED, ITEM, json!({})),
        [run(ITEM_PUBLISH, vec![s("ci_1"), s(AT)])]
    );
    for kind in [ITEM_RETIRED, ITEM_ARCHIVED] {
        assert_eq!(
            steps(kind, ITEM, json!({})),
            [run(ITEM_RETIRE, vec![s("ci_1"), s(AT)])]
        );
    }
    assert_eq!(
        steps(CATEGORY_ASSIGNED, ITEM, json!({"categoryId": "cat_1"})),
        [run(CATEGORY_ASSIGN, vec![s("ci_1"), s("cat_1"), s(AT)])]
    );
    assert_eq!(
        steps(CATEGORY_REMOVED, ITEM, json!({})),
        [run(CATEGORY_REMOVE, vec![s("ci_1"), None, s(AT)])]
    );
}

#[test]
fn reference_records_write_then_refresh_their_scope() {
    let refresh = |id: &str| run(REFRESH, vec![s(id), s(AT)]);
    let data = json!({
        "typeKey": "product-line",
        "name": "Scarlet & Violet",
        "relationships": [{"relationshipType": "part-of", "referenceId": "ref_0", "weight": 1e21}]
    });
    assert_eq!(
        steps(REFERENCE_CREATED, REFERENCE, data.clone()),
        [
            run(
                REFERENCE_UPSERT,
                vec![
                    s("ref_1"),
                    s("product-line"),
                    s("Scarlet & Violet"),
                    s(r#"[{"referenceId":"ref_0","relationshipType":"part-of","weight":1e+21}]"#),
                    s(AT),
                    s("2")
                ]
            ),
            refresh("ref_1"),
        ]
    );
    // The payload's id wins over the stream; a missing array is empty.
    assert_eq!(
        steps(
            REFERENCE_REVISED,
            "elsewhere",
            json!({"referenceRecordId": "ref_2", "typeKey": "set", "relationships": {}})
        ),
        [
            run(
                REFERENCE_UPSERT,
                vec![s("ref_2"), s("set"), s(""), s("[]"), s(AT), s("2")]
            ),
            refresh("ref_2"),
        ]
    );
    assert_eq!(
        steps(REFERENCE_REVISED, "elsewhere", json!({"typeKey": "set"})),
        [Step::Throw("streamId")]
    );
    assert_eq!(
        steps(REFERENCE_CREATED, REFERENCE, json!({"typeKey": {"k": 1}})),
        [Step::Stall("typeKey")]
    );
    for (kind, status) in [
        (REFERENCE_PUBLISHED, "active"),
        (REFERENCE_DEPRECATED, "deprecated"),
        (REFERENCE_ARCHIVED, "archived"),
    ] {
        assert_eq!(
            steps(kind, REFERENCE, json!({})),
            [
                run(REFERENCE_STATUS, vec![s("ref_1"), s(status), s(AT), s("2")]),
                refresh("ref_1"),
            ]
        );
    }
}

#[test]
fn external_references_link_and_unlink() {
    let keys = json!({"providerKey": "tcg", "externalKey": "42"});
    assert_eq!(
        steps(ITEM_LINKED, ITEM, keys.clone()),
        [run(
            EXTERNAL_ITEM_LINK,
            vec![s("tcg"), s("42"), s("ci_1"), s(AT)]
        )]
    );
    assert_eq!(
        steps(ITEM_UNLINKED, "anything", keys.clone()),
        [run(EXTERNAL_ITEM_UNLINK, vec![s("tcg"), s("42")])]
    );
    assert_eq!(
        steps(PRODUCT_UNLINKED, "anything", keys.clone()),
        [run(EXTERNAL_PRODUCT_UNLINK, vec![s("tcg"), s("42")])]
    );
    let mut linked = keys.clone();
    linked["selectedOptions"] = json!([
        {"dimensionId": " finish ", "optionId": "Foil"},
        {"dimensionId": "condition", "optionId": "NM", "extra": true},
        {"dimensionId": "x"}
    ]);
    assert_eq!(
        steps(PRODUCT_LINKED, ITEM, linked.clone()),
        [run(
            EXTERNAL_PRODUCT_LINK,
            vec![
                s("tcg"),
                s("42"),
                s("ci_1"),
                s("ci_1::condition:NM|finish:Foil"),
                s(
                    r#"[{"dimensionId":" finish ","optionId":"Foil"},{"dimensionId":"condition","optionId":"NM"}]"#
                ),
                s(AT)
            ]
        )]
    );
    assert_eq!(
        steps(PRODUCT_LINKED, ITEM, keys.clone()),
        [run(
            EXTERNAL_PRODUCT_LINK,
            vec![s("tcg"), s("42"), s("ci_1"), s("ci_1::"), s("[]"), s(AT)]
        )]
    );
    linked["selectedOptions"][1]["optionId"] = json!("Near Mint");
    assert_eq!(
        steps(PRODUCT_LINKED, ITEM, linked),
        [Step::Stall("selectedOptions")]
    );
    assert_eq!(
        steps(PRODUCT_LINKED, "catalog.category-c", keys),
        [Step::Throw("streamId")]
    );
}

#[test]
fn other_types_and_non_objects() {
    assert_eq!(
        plan(&fact("catalog.catalog-item.renamed", ITEM, json!({}))),
        Ok(None)
    );
    assert_eq!(
        plan(&fact(ITEM_PUBLISHED, ITEM, json!([]))),
        Err(NotAnObject)
    );
}

#[test]
fn localized_text_follows_the_incumbent() {
    let text = |v: Value| text::coerce(Some(&v)).map(|values| text::resolve(&values));
    assert_eq!(text(json!("  a  ")), Ok("a".to_owned()));
    assert_eq!(text(json!(5)), Ok(String::new()));
    assert_eq!(
        text(json!({"values": {"EN": " b ", "en": "c"}})),
        Ok("c".to_owned())
    );
    assert_eq!(text(json!({"values": {"en": "  "}})), Ok(String::new()));
    assert_eq!(text(json!({"values": ["zero"]})), Err(Refusal::Locale));
    assert_eq!(
        text(json!({"values": {"\u{e9}n": "x"}})),
        Err(Refusal::ForeignLocale)
    );
}
