use super::*;
use crate::schema::{Choice, build, clauses, rules};
use crate::text::{coerce, coerce_option_label, normalize_locale, resolve};
use std::collections::HashMap;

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

fn ops(kind: &str, stream: &str, payload: Value) -> Vec<Op> {
    plan(&fact(kind, stream, payload)).unwrap()
}

fn refused(kind: &str, stream: &str, payload: Value) -> Refusal {
    plan(&fact(kind, stream, payload)).unwrap_err()
}

fn s(v: &str) -> Option<String> {
    Some(v.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v5"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:inventory.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Inventory's worker graph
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
}

/// The statements are the incumbent's text with Inventory's tables in place
/// of the mirror's placeholders, and the options are Inventory's, so a change
/// there fails here.
#[test]
fn the_statements_and_options_are_the_incumbent_text() {
    let mirror = include_str!(
        "../../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts"
    )
    .replace("${tables.items}", "inventory_catalog_items")
    .replace("${tables.blueprints}", "inventory_catalog_blueprints")
    .replace("${tables.dimensions}", "inventory_catalog_dimensions")
    .replace(
        "${tables.dimensionOptions}",
        "inventory_catalog_dimension_options",
    )
    .replace("${idColumn}", "dimension_id")
    .replace("${nameColumn}", "name")
    .replace("${table}", "inventory_catalog_dimensions");
    let projection = include_str!("../../projection.ts");
    let store = include_str!("../../../../../channel-sku-links/read-model/store.ts");
    for sql in [
        NAMES,
        BLUEPRINT,
        CHOICES,
        ITEM,
        ITEM_SCHEMA,
        BLUEPRINT_SCHEMA,
        BY_DIMENSION,
        BY_OPTION,
        ITEM_STATUS,
        DIMENSION,
        OPTION,
        ITEM_CREATED,
        BLUEPRINT_ASSIGNED,
        ITEM_PUBLISHED,
        BLUEPRINT_CREATED,
        BLUEPRINT_REVISED,
        BLUEPRINT_RULES,
        BLUEPRINT_ORDER,
        BLUEPRINT_PUBLISHED,
        DISPLAY_IDENTITY,
    ] {
        assert!(mirror.contains(&format!("`{sql}`")), "{sql}");
    }
    // A page of it changes what the whole statement does, for those items.
    let paged = BLUEPRINT_SCHEMA
        .replace("$2::jsonb", "$3::text::jsonb")
        .replace(
            "WHERE blueprint_id = $1",
            "WHERE catalog_item_id = ANY($1)\n       AND blueprint_id = $2",
        );
    assert_eq!(PAGE_SCHEMA, paged);
    for sql in [
        CARD_VARIANT,
        CARD_NUMBER,
        PRODUCT_REFERENCE_LINKED,
        CATALOG_ITEM_REFERENCE_LINKED,
        PRODUCT_REFERENCE_UNLINKED,
        CATALOG_ITEM_REFERENCE_UNLINKED,
        GTIN_LINKED,
        GTIN_UNLINKED,
    ] {
        assert!(projection.contains(&format!("`{sql}`")), "{sql}");
    }
    assert!(store.contains(&format!("`{REOPEN}`")));
    for option in [
        "tablePrefix: \"inventory_catalog\",",
        "refreshProductSchemaOnItemPublished: true,",
        "blueprintDraftStatusOnUpsert: false,",
        "optionalHandlers: { displayIdentityResolved: true },",
    ] {
        assert!(projection.contains(option), "{option}");
    }
    assert!(!projection.contains("itemStatusTransitions"));
    for default in [
        "spec.itemStatusTransitions?.published ?? \"active\"",
        "spec.itemStatusTransitions?.retired ?? \"archived\"",
        "spec.itemStatusTransitions?.archived ?? \"archived\"",
        "export const CATALOG_ITEM_STREAM_PREFIX = \"catalog.item-\";",
        "export const CATALOG_BLUEPRINT_STREAM_PREFIX = \"catalog.blueprint-\";",
        "export const CATALOG_DIMENSION_STREAM_PREFIX = \"catalog.dimension-\";",
    ] {
        assert!(mirror.contains(default), "{default}");
    }
    let seeds = include_str!("../../../../../../../../contracts/catalog-seed/ids.ts");
    assert!(seeds.contains(&format!("cardNumber: \"{CARD_NUMBER_FIELD}\"")));
    assert!(seeds.contains(&format!("cardVariant: \"{CARD_VARIANT_FIELD}\"")));
}

#[test]
fn a_created_item_binds_its_resolved_text_and_refreshes() {
    assert_eq!(
        ops(
            ITEM_CREATED_EVENT,
            "catalog.item-itm_1",
            json!({"itemId": "itm_1", "title": " Pikachu ", "subtitle": {"values": {"en": " Base "}}}),
        ),
        vec![
            Op::Write(
                ITEM_CREATED,
                vec![s("itm_1"), s("en"), s("Pikachu"), s("Base"), s(AT)]
            ),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    // A blank subtitle is NULL; a language code and a numeric id bind as text.
    assert_eq!(
        ops(
            ITEM_CREATED_EVENT,
            "anywhere",
            json!({"itemId": 7, "languageCode": "ja", "title": {"values": {"ja": "x"}}, "subtitle": "  "}),
        )[0],
        Op::Write(ITEM_CREATED, vec![s("7"), s("ja"), s(""), None, s(AT)])
    );
}

#[test]
fn item_lifecycle_facts_read_their_stream_id() {
    let stream = "catalog.item-itm_1";
    assert_eq!(
        ops(
            BLUEPRINT_ASSIGNED_EVENT,
            stream,
            json!({"blueprintId": "bp_1"})
        ),
        vec![
            Op::Write(BLUEPRINT_ASSIGNED, vec![s("itm_1"), s("bp_1"), s(AT)]),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    assert_eq!(
        ops(ITEM_PUBLISHED_EVENT, stream, json!({})),
        vec![
            Op::Write(ITEM_PUBLISHED, vec![s("itm_1"), s("active"), s(AT)]),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    for kind in [ITEM_RETIRED_EVENT, ITEM_ARCHIVED_EVENT] {
        assert_eq!(
            ops(kind, stream, json!({})),
            vec![Op::Write(
                ITEM_STATUS,
                vec![s("itm_1"), s("archived"), s(AT)]
            )]
        );
    }
    let wrong = refused(ITEM_PUBLISHED_EVENT, "catalog.blueprint-bp_1", json!({}));
    assert_eq!(wrong, Refusal::WrongStream);
    assert!(wrong.quarantines());
}

#[test]
fn blueprint_facts_write_and_refresh_their_items() {
    let stream = "catalog.blueprint-bp_1";
    assert_eq!(
        ops(
            BLUEPRINT_CREATED_EVENT,
            "x",
            json!({"blueprintId": "bp_1", "name": "Cards"})
        ),
        vec![Op::Write(
            BLUEPRINT_CREATED,
            vec![s("bp_1"), s("Cards"), s(AT)]
        )]
    );
    assert_eq!(
        ops(BLUEPRINT_REVISED_EVENT, stream, json!({"name": 3})),
        vec![
            Op::Write(BLUEPRINT_REVISED, vec![s("bp_1"), s(""), s(AT)]),
            Op::RefreshBlueprint("bp_1".into()),
        ]
    );
    assert_eq!(
        ops(
            DIMENSIONS_SET_EVENT,
            stream,
            // Keys in lexical order, so either serde_json build agrees; the column is jsonb.
            json!({"dimensionRules": [{"dimensionId": "d", "n": 1.0, "required": true}]})
        )[0],
        Op::Write(
            BLUEPRINT_RULES,
            vec![
                s("bp_1"),
                s(r#"[{"dimensionId":"d","n":1,"required":true}]"#),
                s(AT)
            ]
        )
    );
    assert_eq!(
        ops(
            RESOLUTION_RULES_SET_EVENT,
            stream,
            json!({"canonicalDimensionOrder": "d"})
        )[0],
        Op::Write(BLUEPRINT_ORDER, vec![s("bp_1"), s("[]"), s(AT)])
    );
    assert_eq!(
        ops(BLUEPRINT_PUBLISHED_EVENT, stream, json!({})),
        vec![
            Op::Write(BLUEPRINT_PUBLISHED, vec![s("bp_1"), s(AT)]),
            Op::RefreshBlueprint("bp_1".into()),
        ]
    );
}

#[test]
fn dimension_facts_find_their_blueprints_with_the_incumbent_binds() {
    assert_eq!(
        ops(
            DIMENSION_CREATED_EVENT,
            "x",
            json!({"dimensionId": "dim_1", "name": "Finish"})
        ),
        vec![
            Op::Write(DIMENSION, vec![s("dim_1"), s("Finish"), s(AT)]),
            Op::RefreshByDimension([
                s(r#"[{"dimensionId":"dim_1"}]"#),
                s(r#"["dim_1"]"#),
                s("dim_1")
            ]),
        ]
    );
    // An absent id: `[{}]`, `[null]` and NULL (the insert then fails).
    assert_eq!(
        ops(DIMENSION_CREATED_EVENT, "x", json!({"name": "Finish"}))[1],
        Op::RefreshByDimension([s("[{}]"), s("[null]"), None])
    );
    assert_eq!(
        ops(DIMENSION_CREATED_EVENT, "x", json!({"dimensionId": 5e-7}))[1],
        Op::RefreshByDimension([s(r#"[{"dimensionId":5e-7}]"#), s("[5e-7]"), s("5e-7")])
    );
    assert_eq!(
        ops(
            DIMENSION_REVISED_EVENT,
            "catalog.dimension-dim_2",
            json!({"name": "F"})
        )[0],
        Op::Write(DIMENSION, vec![s("dim_2"), s("F"), s(AT)])
    );
}

#[test]
fn an_option_binds_its_label_map_and_its_resolved_label() {
    let written = ops(
        OPTION_ADDED_EVENT,
        "catalog.dimension-dim_1",
        json!({"optionId": "opt_1", "code": "holo", "label": null,
               "labels": [{"locale": "EN", "value": "A"}, {"locale": "ja", "value": "B"}, {"locale": "en", "value": " C "}, 4]}),
    );
    let Op::Write(sql, binds) = &written[0] else {
        panic!("{written:?}")
    };
    assert_eq!(*sql, OPTION);
    assert_eq!(binds[0..3], [s("opt_1"), s("dim_1"), s("holo")]);
    // Both English entries normalize to `en`; the later one wins.
    let label: Value = serde_json::from_str(binds[3].as_deref().unwrap()).unwrap();
    assert_eq!(
        label,
        json!({"defaultLocale": "en", "values": {"en": "C", "ja": "B"}})
    );
    assert_eq!(binds[4], s("C"));
    assert_eq!(binds[5..], [s(AT), None]);
    assert_eq!(written[1], Op::RefreshByOption(s("opt_1")));
}

/// Null and absent keep what is stored; anything else is written, an empty list included.
#[test]
fn an_option_binds_the_clauses_its_event_carries() {
    for (clauses, bound) in [
        (Value::Null, None),
        (json!([]), s("[]")),
        (
            json!([{"dimensionId": "d2", "optionIds": ["o1"]}]),
            s(r#"[{"dimensionId":"d2","optionIds":["o1"]}]"#),
        ),
    ] {
        let written = ops(
            OPTION_ADDED_EVENT,
            "catalog.dimension-dim_1",
            json!({"optionId": "opt_1", "code": "holo", "label": "Holo", "appliesWhen": clauses}),
        );
        let Op::Write(_, binds) = &written[0] else {
            panic!("{written:?}")
        };
        assert_eq!(binds[6], bound, "{clauses}");
    }
}

#[test]
fn display_identity_trims_a_string_subtitle_and_throws_on_another() {
    assert_eq!(
        ops(
            DISPLAY_IDENTITY_EVENT,
            "x",
            json!({"catalogItemId": "itm_1", "title": "T", "subtitle": " S "})
        ),
        vec![
            Op::Write(
                DISPLAY_IDENTITY,
                vec![s("itm_1"), s("en"), s("T"), s("S"), s(AT)]
            ),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    let refusal = refused(
        DISPLAY_IDENTITY_EVENT,
        "x",
        json!({"catalogItemId": ["itm_1"], "subtitle": 4}),
    );
    assert_eq!(refusal, Refusal::Subtitle);
    assert!(refusal.quarantines());
    assert_eq!(
        refused(
            DISPLAY_IDENTITY_EVENT,
            "x",
            json!({"catalogItemId": ["itm_1"]})
        ),
        Refusal::ArrayBind("catalogItemId")
    );
}

#[test]
fn references_and_gtins_write_one_statement() {
    let stream = "catalog.item-itm_1";
    assert_eq!(
        ops(
            PRODUCT_REFERENCE_LINKED_EVENT,
            stream,
            json!({"providerKey": "p", "externalKey": 9, "selectedOptions": [{"o": 1}]})
        ),
        vec![Op::Write(
            PRODUCT_REFERENCE_LINKED,
            vec![s("p"), s("9"), s("itm_1"), s(r#"[{"o":1}]"#), s(AT)]
        )]
    );
    assert_eq!(
        ops(
            PRODUCT_REFERENCE_LINKED_EVENT,
            stream,
            json!({"providerKey": "p", "externalKey": "e"})
        )[0],
        Op::Write(
            PRODUCT_REFERENCE_LINKED,
            vec![s("p"), s("e"), s("itm_1"), s("[]"), s(AT)]
        )
    );
    // Unlinking reads no stream id.
    assert_eq!(
        ops(
            PRODUCT_REFERENCE_UNLINKED_EVENT,
            "elsewhere",
            json!({"providerKey": "p", "externalKey": "e"})
        ),
        vec![Op::Write(PRODUCT_REFERENCE_UNLINKED, vec![s("p"), s("e")])]
    );
    assert_eq!(
        ops(GTIN_LINKED_EVENT, stream, json!({"gtin": "0123"})),
        vec![Op::Write(
            GTIN_LINKED,
            vec![s("0123"), s("itm_1"), None, s(AT)]
        )]
    );
    assert_eq!(
        ops(GTIN_UNLINKED_EVENT, "elsewhere", json!({"gtin": "0123"})),
        vec![Op::Write(GTIN_UNLINKED, vec![s("0123")])]
    );
}

#[test]
fn only_card_evidence_fields_are_mirrored() {
    let stream = "catalog.item-itm_1";
    assert_eq!(
        ops(
            FIELD_VALUE_SET_EVENT,
            stream,
            json!({"fieldId": CARD_VARIANT_FIELD, "value": " Holo "})
        ),
        vec![Op::Evidence {
            sql: CARD_VARIANT,
            item: "itm_1".into(),
            value: s("Holo"),
            at: AT.into()
        }]
    );
    assert_eq!(
        ops(
            FIELD_VALUE_SET_EVENT,
            stream,
            json!({"fieldId": CARD_NUMBER_FIELD, "value": 4})
        ),
        vec![Op::Evidence {
            sql: CARD_NUMBER,
            item: "itm_1".into(),
            value: None,
            at: AT.into()
        }]
    );
    assert_eq!(
        ops(
            FIELD_VALUE_CLEARED_EVENT,
            stream,
            json!({"fieldId": CARD_NUMBER_FIELD, "value": "4"})
        ),
        vec![Op::Evidence {
            sql: CARD_NUMBER,
            item: "itm_1".into(),
            value: None,
            at: AT.into()
        }]
    );
    // Another field writes nothing and reads no stream id.
    assert!(
        ops(
            FIELD_VALUE_SET_EVENT,
            "elsewhere",
            json!({"fieldId": "fld_other"})
        )
        .is_empty()
    );
}

#[test]
fn unsubscribed_types_plan_nothing_and_payloads_must_be_objects() {
    assert!(ops("catalog.catalog-item.metadata-revised", "x", json!(null)).is_empty());
    let refusal = refused(GTIN_UNLINKED_EVENT, "x", json!([1]));
    assert_eq!(refusal, Refusal::Data);
    assert!(!refusal.quarantines());
    assert_eq!(
        refused(GTIN_UNLINKED_EVENT, "x", json!({"gtin": {"a": 1}})),
        Refusal::ObjectBind("gtin")
    );
}

#[test]
fn localized_text_follows_the_incumbent() {
    let one = |v: Value| coerce(Some(&v));
    assert_eq!(resolve(&one(json!("  a  ")).unwrap()), "a");
    assert!(one(json!(["a"])).unwrap().is_empty());
    assert!(one(json!(4)).unwrap().is_empty());
    assert!(coerce(None).unwrap().is_empty());
    // jsonb lists `en` before ` en`, so ` en` is the later entry and wins.
    assert_eq!(
        resolve(&one(json!({"values": {" en": "B", "en": "A"}})).unwrap()),
        "B"
    );
    // Blank and non-string text is dropped before its locale is checked.
    assert!(
        one(json!({"values": {"jp": " ", "x": 1}}))
            .unwrap()
            .is_empty()
    );
    assert_eq!(one(json!({"values": {"jp": "a"}})), Err(Refusal::Locale));
    assert_eq!(one(json!({"values": ["a"]})), Err(Refusal::Locale));
    assert_eq!(one(json!({"values": {"": "a"}})), Err(Refusal::Locale));
    assert_eq!(
        one(json!({"values": {"\u{212a}o": "a"}})),
        Err(Refusal::ForeignLocale)
    );
    // A throwing ASCII locale outranks a foreign one, as JavaScript throws on it either way.
    assert_eq!(
        one(json!({"values": {"\u{212a}o": "a", "e": "b"}})),
        Err(Refusal::Locale)
    );
    // Non-ASCII whitespace is trimmed off a locale.
    assert_eq!(
        resolve(&one(json!({"values": {"\u{a0}EN": "c"}})).unwrap()),
        "c"
    );
    let label = coerce_option_label(Some(
        &json!([{"locale": "en", "value": "A"}, {"locale": "en", "value": "B"}]),
    ))
    .unwrap();
    assert_eq!(resolve(&label), "B");
    assert_eq!(
        resolve(&coerce_option_label(Some(&json!("  x"))).unwrap()),
        "x"
    );
    for (input, expected) in [
        ("EN-us", Some("en-US")),
        ("zh-hant-tw", Some("zh-Hant-TW")),
        ("sr-LATN", Some("sr-Latn")),
        ("es-419", Some("es-419")),
        ("de-ch-1996", Some("de-CH-1996")),
        ("ast", Some("ast")),
        ("JP", None),
        ("jpn", Some("jpn")),
        ("en-", None),
        ("e", None),
        ("en_US", None),
        ("en-toolongpart", None),
        ("1a", None),
    ] {
        assert_eq!(normalize_locale(input).as_deref(), expected, "{input}");
    }
}

#[test]
fn a_schema_rebuilds_from_regular_rules() {
    let parsed = rules(
        &json!([
            {"dimensionId": "d1", "required": true, "allowedOptionIds": ["o1", "o2"]},
            {"dimensionId": "d2", "appliesWhen": [{"dimensionId": "d1", "optionIds": ["o1"]}, {"dimensionId": "d3"}], "allowedOptionIds": null},
        ]),
        &json!(["d2", 4, "d4", "d1"]),
    )
    .unwrap();
    assert_eq!(parsed.dimension_ids(), ["d1", "d2", "d3", "d4"]);
    assert_eq!(parsed.option_ids(), ["o1", "o2", "o1"]);
    let names = HashMap::from([("d1".to_owned(), "Finish".to_owned())]);
    let choices = HashMap::from([
        (
            "o1".to_owned(),
            Choice {
                code: s("holo"),
                label_i18n: json!({"defaultLocale": "en", "values": {"en": "Holo"}}),
                label: s("Holo"),
                applies_when: Vec::new(),
            },
        ),
        (
            "o2".to_owned(),
            Choice {
                code: s("rev"),
                label_i18n: Value::Null,
                label: s(" Reverse "),
                applies_when: clauses(Some(&json!([
                    {"dimensionId": "d2", "optionIds": ["o3"]},
                    {"dimensionId": "d4"},
                ])))
                .unwrap(),
            },
        ),
    ]);
    assert_eq!(
        build(&parsed, &names, &choices),
        json!({
            "canonicalDimensionOrder": [
                {"dimensionId": "d2", "dimensionName": "d2"},
                {"dimensionId": "d4", "dimensionName": "d4"},
                {"dimensionId": "d1", "dimensionName": "Finish"},
            ],
            "dimensions": [
                {"dimensionId": "d1", "dimensionName": "Finish", "required": true, "appliesWhen": [], "allowedOptions": [
                    {"optionId": "o1", "code": "holo", "label_i18n": {"defaultLocale": "en", "values": {"en": "Holo"}}, "label": "Holo"},
                    {"optionId": "o2", "code": "rev", "label_i18n": {"defaultLocale": "en", "values": {"en": "Reverse"}}, "label": " Reverse ", "appliesWhen": [
                        {"dimensionId": "d2", "optionIds": ["o3"]},
                        {"dimensionId": "d4", "optionIds": []},
                    ]},
                ]},
                {"dimensionId": "d2", "dimensionName": "d2", "appliesWhen": [
                    {"dimensionId": "d1", "optionIds": ["o1"]},
                    {"dimensionId": "d3", "optionIds": []},
                ], "allowedOptions": []},
            ],
        })
    );
    // A missing option falls back to its id throughout.
    let missing = rules(
        &json!([{"dimensionId": "d", "allowedOptionIds": ["o9"]}]),
        &json!("x"),
    )
    .unwrap();
    assert_eq!(
        build(&missing, &HashMap::new(), &HashMap::new())["dimensions"][0]["allowedOptions"],
        json!([{"optionId": "o9", "code": "o9", "label_i18n": {"defaultLocale": "en", "values": {"en": "o9"}}, "label": "o9"}])
    );
    assert!(
        rules(&json!({"not": "rules"}), &json!(null))
            .unwrap()
            .rules
            .is_empty()
    );
}

#[test]
fn irregular_rules_refuse_a_schema() {
    for irregular in [
        json!([null]),
        json!(["d1"]),
        json!([{"dimensionId": 4}]),
        json!([{"dimensionId": "d", "appliesWhen": "d2"}]),
        json!([{"dimensionId": "d", "appliesWhen": [null]}]),
        json!([{"dimensionId": "d", "appliesWhen": [{"dimensionId": "d2", "optionIds": "o"}]}]),
        json!([{"dimensionId": "d", "allowedOptionIds": [1]}]),
    ] {
        assert_eq!(
            rules(&irregular, &json!([])),
            Err(Refusal::Schema),
            "{irregular}"
        );
    }
}
