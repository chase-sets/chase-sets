use super::*;
use crate::schema::{Choice, build, clauses, rules};
use crate::text::{coerce, coerce_option_label, normalize_locale, resolve};
use std::collections::HashMap;

const AT: &str = "2026-12-01T00:00:00.000Z";

/// Every option set away from its default, over a fixture prefix.
const ALL: Spec = Spec {
    statements: statements!(
        "fx_catalog_items",
        "fx_catalog_blueprints",
        "fx_catalog_dimensions",
        "fx_catalog_dimension_options",
    ),
    published: "live",
    retired: "retired",
    archived: "missing",
    refresh_on_publish: true,
    draft_status: false,
    metadata_revised: true,
    display_identity: true,
};
/// Every option at its default.
const DEFAULT: Spec = Spec {
    published: "active",
    retired: "archived",
    archived: "archived",
    refresh_on_publish: false,
    draft_status: true,
    metadata_revised: false,
    display_identity: false,
    ..ALL
};
const SQL: Statements = ALL.statements;

fn data(payload: Value) -> Map<String, Value> {
    match payload {
        Value::Object(map) => map,
        other => panic!("{other}"),
    }
}

fn plan_with(spec: &Spec, kind: &str, stream: &str, payload: Value) -> Result<Vec<Op>, Refusal> {
    spec.plan(kind, stream, &data(payload), AT)
        .expect("a handled type")
}

fn ops(kind: &str, stream: &str, payload: Value) -> Vec<Op> {
    plan_with(&ALL, kind, stream, payload).unwrap()
}

fn refused(kind: &str, stream: &str, payload: Value) -> Refusal {
    plan_with(&ALL, kind, stream, payload).unwrap_err()
}

fn s(v: &str) -> Option<String> {
    Some(v.to_owned())
}

/// Each statement is `catalog-mirror.ts`'s text with the prefix's tables in
/// place of its placeholders, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../catalog-mirror.ts");
    let mirror = source
        .replace("${tables.items}", "fx_catalog_items")
        .replace("${tables.blueprints}", "fx_catalog_blueprints")
        .replace("${tables.dimensions}", "fx_catalog_dimensions")
        .replace("${tables.dimensionOptions}", "fx_catalog_dimension_options")
        .replace("${idColumn}", "dimension_id")
        .replace("${nameColumn}", "name")
        .replace("${table}", "fx_catalog_dimensions");
    let all = [
        SQL.names,
        SQL.blueprint,
        SQL.choices,
        SQL.item,
        SQL.item_schema,
        SQL.blueprint_schema,
        SQL.by_dimension,
        SQL.by_option,
        SQL.item_status,
        SQL.dimension,
        SQL.option,
        SQL.item_created,
        SQL.blueprint_assigned,
        SQL.item_published,
        SQL.blueprint_created_draft,
        SQL.blueprint_created,
        SQL.blueprint_revised_draft,
        SQL.blueprint_revised,
        SQL.blueprint_rules,
        SQL.blueprint_order,
        SQL.blueprint_published_draft,
        SQL.blueprint_published,
        SQL.metadata_revised,
        SQL.display_identity,
    ];
    // Every statement in the source, in its order, and no other.
    let mut found = Vec::new();
    let mut rest = mirror.as_str();
    while let Some(start) = rest.find('`') {
        let after = &rest[start + 1..];
        let end = after.find('`').unwrap();
        let literal = &after[..end];
        if ["SELECT", "INSERT", "UPDATE", "DELETE", "WITH"]
            .iter()
            .any(|k| literal.starts_with(k))
        {
            found.push(literal.to_owned());
        }
        rest = &after[end + 1..];
    }
    assert_eq!(found, all.map(str::to_owned));
    // A page of it changes what the whole statement does, for those items.
    let paged = SQL
        .blueprint_schema
        .replace("$2::jsonb", "$3::text::jsonb")
        .replace(
            "WHERE blueprint_id = $1",
            "WHERE catalog_item_id = ANY($1)\n       AND blueprint_id = $2",
        );
    assert_eq!(SQL.page_schema, paged);
    for default in [
        "spec.itemStatusTransitions?.published ?? \"active\"",
        "spec.itemStatusTransitions?.retired ?? \"archived\"",
        "spec.itemStatusTransitions?.archived ?? \"archived\"",
        "spec.blueprintDraftStatusOnUpsert ?? true",
        "if (spec.refreshProductSchemaOnItemPublished) {",
        "if (spec.optionalHandlers?.metadataRevised) {",
        "if (spec.optionalHandlers?.displayIdentityResolved) {",
        "export const CATALOG_ITEM_STREAM_PREFIX = \"catalog.item-\";",
        "export const CATALOG_BLUEPRINT_STREAM_PREFIX = \"catalog.blueprint-\";",
        "export const CATALOG_DIMENSION_STREAM_PREFIX = \"catalog.dimension-\";",
    ] {
        assert!(source.contains(default), "{default}");
    }
    // The handler keys in the source's order.
    let mut keys = Vec::new();
    for line in source.lines() {
        let line = line.trim();
        for key in ALL.handlers() {
            if line.starts_with(&format!("\"{key}\":"))
                || line.starts_with(&format!("handlers[\"{key}\"] ="))
            {
                keys.push(key);
            }
        }
    }
    assert_eq!(keys, ALL.handlers());
    assert_eq!(
        DEFAULT.handlers(),
        CORE_EVENTS.to_vec(),
        "optional handlers are opt-in"
    );
}

/// The JavaScript helpers agree with their definitions.
#[test]
fn javascript_helpers() {
    assert_eq!(js::trim("\u{feff}\u{a0} a \u{85}"), "a \u{85}");
    assert_eq!(js::number(1.0), "1");
    assert_eq!(js::number(5e-7), "5e-7");
    assert_eq!(js::number(1e21), "1e+21");
    assert_eq!(
        js::stringify(&json!({"a": [1.5, null, true, "\u{2028}"], "b": 1e300})),
        "{\"a\":[1.5,null,true,\"\u{2028}\"],\"b\":1e+300}"
    );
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
                SQL.item_created,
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
        Op::Write(SQL.item_created, vec![s("7"), s("ja"), s(""), None, s(AT)])
    );
}

#[test]
fn metadata_revision_rewrites_the_item_text_from_its_stream() {
    assert_eq!(
        ops(
            METADATA_REVISED_EVENT,
            "catalog.item-itm_1",
            json!({"title": {"values": {"en": " Pika "}}, "subtitle": null, "languageCode": "fr"}),
        ),
        vec![
            Op::Write(
                SQL.metadata_revised,
                vec![s("itm_1"), s("fr"), s("Pika"), None, s(AT)]
            ),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    // The stream is read before the text: a wrong stream throws first.
    assert_eq!(
        refused(
            METADATA_REVISED_EVENT,
            "catalog.blueprint-x",
            json!({"title": {"values": {"jp": "x"}}})
        ),
        Refusal::WrongStream
    );
    assert_eq!(
        refused(
            METADATA_REVISED_EVENT,
            "catalog.item-x",
            json!({"title": "T", "languageCode": ["en"]})
        ),
        Refusal::ArrayBind("languageCode")
    );
}

#[test]
fn item_lifecycle_facts_follow_the_spec() {
    let stream = "catalog.item-itm_1";
    assert_eq!(
        ops(
            BLUEPRINT_ASSIGNED_EVENT,
            stream,
            json!({"blueprintId": "bp_1"})
        ),
        vec![
            Op::Write(SQL.blueprint_assigned, vec![s("itm_1"), s("bp_1"), s(AT)]),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    assert_eq!(
        ops(ITEM_PUBLISHED_EVENT, stream, json!({})),
        vec![
            Op::Write(SQL.item_published, vec![s("itm_1"), s("live"), s(AT)]),
            Op::RefreshItem(s("itm_1")),
        ]
    );
    // Without `refreshProductSchemaOnItemPublished` a publication only writes.
    assert_eq!(
        plan_with(&DEFAULT, ITEM_PUBLISHED_EVENT, stream, json!({})).unwrap(),
        vec![Op::Write(
            SQL.item_published,
            vec![s("itm_1"), s("active"), s(AT)]
        )]
    );
    for (spec, retired, archived) in [
        (&ALL, "retired", "missing"),
        (&DEFAULT, "archived", "archived"),
    ] {
        for (kind, status) in [
            (ITEM_RETIRED_EVENT, retired),
            (ITEM_ARCHIVED_EVENT, archived),
        ] {
            assert_eq!(
                plan_with(spec, kind, stream, json!({})).unwrap(),
                vec![Op::Write(
                    SQL.item_status,
                    vec![s("itm_1"), s(status), s(AT)]
                )]
            );
        }
    }
    let wrong = refused(ITEM_PUBLISHED_EVENT, "catalog.blueprint-bp_1", json!({}));
    assert_eq!(wrong, Refusal::WrongStream);
    assert!(wrong.quarantines());
}

#[test]
fn blueprint_facts_write_and_refresh_their_items() {
    let stream = "catalog.blueprint-bp_1";
    for (spec, created, revised, published) in [
        (
            &ALL,
            SQL.blueprint_created,
            SQL.blueprint_revised,
            SQL.blueprint_published,
        ),
        (
            &DEFAULT,
            SQL.blueprint_created_draft,
            SQL.blueprint_revised_draft,
            SQL.blueprint_published_draft,
        ),
    ] {
        assert_eq!(
            plan_with(
                spec,
                BLUEPRINT_CREATED_EVENT,
                "x",
                json!({"blueprintId": "bp_1", "name": "Cards"})
            )
            .unwrap(),
            vec![Op::Write(created, vec![s("bp_1"), s("Cards"), s(AT)])]
        );
        assert_eq!(
            plan_with(spec, BLUEPRINT_REVISED_EVENT, stream, json!({"name": 3})).unwrap(),
            vec![
                Op::Write(revised, vec![s("bp_1"), s(""), s(AT)]),
                Op::RefreshBlueprint("bp_1".into()),
            ]
        );
        assert_eq!(
            plan_with(spec, BLUEPRINT_PUBLISHED_EVENT, stream, json!({})).unwrap(),
            vec![
                Op::Write(published, vec![s("bp_1"), s(AT)]),
                Op::RefreshBlueprint("bp_1".into()),
            ]
        );
    }
    assert_eq!(
        ops(
            DIMENSIONS_SET_EVENT,
            stream,
            json!({"dimensionRules": [{"dimensionId": "d", "required": true, "n": 1.0}]})
        )[0],
        Op::Write(
            SQL.blueprint_rules,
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
        Op::Write(SQL.blueprint_order, vec![s("bp_1"), s("[]"), s(AT)])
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
            Op::Write(SQL.dimension, vec![s("dim_1"), s("Finish"), s(AT)]),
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
        Op::Write(SQL.dimension, vec![s("dim_2"), s("F"), s(AT)])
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
    assert_eq!(*sql, SQL.option);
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
                SQL.display_identity,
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
fn a_spec_plans_only_its_handlers() {
    let empty = Map::new();
    for kind in [
        METADATA_REVISED_EVENT,
        DISPLAY_IDENTITY_EVENT,
        "catalog.catalog-item.gtin-linked",
    ] {
        assert!(DEFAULT.plan(kind, "x", &empty, AT).is_none(), "{kind}");
    }
    assert!(
        ALL.plan("catalog.catalog-item.gtin-linked", "x", &empty, AT)
            .is_none()
    );
    assert_eq!(
        refused(
            BLUEPRINT_CREATED_EVENT,
            "x",
            json!({"blueprintId": {"a": 1}})
        ),
        Refusal::ObjectBind("blueprintId")
    );
    assert!(!Refusal::Data.quarantines());
    assert!(!Refusal::Schema.quarantines());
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
