use super::*;
use crate::plan::{refreshes_blueprint, stored_option};
use chase_sets_discovery_projection_slugs::create_marketplace_slug;
use chase_sets_projection_runner::Fact;
use serde_json::{Value, json};

fn find<'a>(v: &'a Value, key: &str, name: &str) -> Option<&'a Value> {
    if v.get(key).and_then(|s| s.as_str()) == Some(name) {
        return Some(v);
    }
    v.as_array()
        .and_then(|a| a.iter().find_map(|v| find(v, key, name)))
        .or_else(|| {
            v.as_object()
                .and_then(|o| o.values().find_map(|v| find(v, key, name)))
        })
}

#[test]
fn binds_the_registered_manifest_contract_and_checkpoint() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runner = find(&contract["runners"], "subscriptionName", SUBSCRIPTION).unwrap();
    assert!(REPLAY.valid());
    assert_eq!(runner["subscriptionVersion"], REPLAY.version);
    assert_eq!(runner["sourceContextName"], REPLAY.source);
    assert_eq!(runner["targetContextName"], REPLAY.target);
    assert_eq!(runner["projectionName"], REPLAY.projection);
    assert_eq!(runner["checkpointKey"], KEY);
    let mut actual: Vec<_> = runner["eventTypes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut expected = EVENT_TYPES;
    actual.sort();
    expected.sort();
    assert_eq!(actual, expected);
    // Every subscribed type the incumbent handles, and only the category
    // lifecycle facts without a handler.
    let unhandled: Vec<_> = EVENT_TYPES
        .iter()
        .filter(|t| runner["handlers"].get(**t).is_none())
        .collect();
    assert_eq!(unhandled, UNHANDLED.iter().collect::<Vec<_>>());
    assert_eq!(runner["errorPolicy"], "strict-per-stream");
    assert_eq!(runner["checkpointBatchSize"], 100);
    assert_eq!(runner["projectionCascadeChunkSize"], BUDGET);
    assert_eq!(runner["inlineApply"], false);
    assert_eq!(runner["streamPrefixes"], "<undefined>");
    assert!(matches!(REPLAY.cascades, Cascades::Bounded { budget } if budget.get() == BUDGET));
    let group = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["projectionName"] == REPLAY.projection)
        .unwrap();
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(
        group
            .get("projectionRevision")
            .and_then(|r| r.as_u64())
            .unwrap_or(1),
        u64::from(REPLAY.revision)
    );
}

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "fact".into(),
        stream: stream.into(),
        version: 1,
        position: 7,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn text(s: &str) -> Bind {
    Bind::Text(s.into())
}

#[test]
fn plans_an_item_create_with_its_localized_slug_and_draft_status() {
    let f = fact(
        "catalog.catalog-item.created",
        "catalog.item-i1",
        json!({
            "itemId": "i1",
            "title": {"defaultLocale": "en", "values": {"en": "Black Lotus"}},
            "subtitle": "",
            "description": 12.5,
            "languageCode": null
        }),
    );
    let planned = plan(&f).unwrap();
    assert_eq!(planned.refresh, Refresh::Item("i1".into()));
    assert_eq!(planned.redirect, None);
    let binds = &planned.statements[0].binds;
    let slug = create_marketplace_slug(&[Some("Black Lotus"), None], "i1");
    assert!(slug.starts_with("black-lotus-i1-"));
    assert_eq!(binds[1], text(&slug));
    assert_eq!(binds[2], text("en"));
    assert_eq!(
        binds[3],
        text(r#"{"defaultLocale":"en","values":{"en":"Black Lotus"}}"#)
    );
    // An empty subtitle is falsy: no map and no resolved text.
    assert_eq!((&binds[5], &binds[6]), (&Bind::Null, &Bind::Null));
    // String(12.5) becomes the only translation.
    assert_eq!(
        binds[7],
        text(r#"{"defaultLocale":"en","values":{"en":"12.5"}}"#)
    );
    assert_eq!(binds[9], text("draft"));
}

#[test]
fn keeps_undefined_members_out_of_json_and_null_binds() {
    let set = plan(&fact(
        "catalog.catalog-item.field-value-set",
        "catalog.item-i1",
        json!({"fieldId": "f"}),
    ))
    .unwrap();
    assert_eq!(set.statements[0].binds[1], text(r#"{"fieldId":"f"}"#));
    let assigned = plan(&fact(
        "catalog.catalog-item.category-assigned",
        "catalog.item-i1",
        json!({}),
    ))
    .unwrap();
    // JSON.stringify(undefined) binds SQL NULL.
    assert_eq!(assigned.statements[0].binds[0], Bind::Null);
    let tags = plan(&fact(
        "catalog.catalog-item.tags-set",
        "catalog.item-i1",
        json!({"tags": [1, "a", 1e21]}),
    ))
    .unwrap();
    assert_eq!(tags.statements[0].binds[0], text(r#"[1,"a",1e+21]"#));
}

#[test]
fn reads_display_identity_with_trim_badges_and_a_redirect() {
    let planned = plan(&fact(
        "catalog.catalog-item.display-identity-resolved",
        "catalog.item-i1",
        json!({"catalogItemId": "i1", "title": "T", "subtitle": " \u{feff}S\u{a0}", "badges": {}}),
    ))
    .unwrap();
    let binds = &planned.statements[0].binds;
    let slug = create_marketplace_slug(&[Some("T"), Some("S")], "i1");
    assert!(slug.starts_with("t-s-i1-"));
    assert_eq!(binds[1], text(&slug));
    assert_eq!(binds[6], text("S"));
    assert_eq!(binds[7], text("[]"));
    let redirect = planned.redirect.unwrap();
    assert_eq!(
        (redirect.entity_kind, redirect.next_slug.as_str()),
        ("item", slug.as_str())
    );
    assert_eq!(
        plan(&fact(
            "catalog.catalog-item.display-identity-resolved",
            "catalog.item-i1",
            json!({"catalogItemId": "i1", "title": "T", "subtitle": 3}),
        )),
        Err(Refusal::Payload("subtitle"))
    );
}

#[test]
fn plans_option_labels_orders_and_reorders_as_the_incumbent_coerces_them() {
    let option = plan(&fact(
        "catalog.dimension.option-added",
        "catalog.dimension-d",
        json!({
            "optionId": "o",
            "code": "c",
            "label": null,
            "labels": [{"locale": "fr", "value": "Rouge"}, {"locale": "en", "value": "Red"}, {"locale": "fr", "value": "R"}, ["x"]],
            "numericValue": 0.1
        }),
    ))
    .unwrap();
    let binds = &option.statements[0].binds;
    assert_eq!(
        binds[3],
        text(r#"{"defaultLocale":"en","values":{"fr":"R","en":"Red"}}"#)
    );
    assert_eq!(binds[4], text("Red"));
    assert_eq!(binds[5], text("0"));
    assert_eq!(binds[6], text("0.1"));
    assert_eq!(option.refresh, Refresh::Option("o".into()));
    assert_eq!(option.statements[0].sql, sql::OPTION);

    // Null and absent keep what is stored; anything else is written, an empty list included.
    for (applies_when, written) in [
        (Value::Null, None),
        (json!([]), Some("[]")),
        (
            json!([{"dimensionId": "e", "optionIds": ["p"]}]),
            Some(r#"[{"dimensionId":"e","optionIds":["p"]}]"#),
        ),
    ] {
        let revised = plan(&fact(
            "catalog.dimension.option-revised",
            "catalog.dimension-d",
            json!({"optionId": "o", "code": "c", "label": "L", "appliesWhen": applies_when}),
        ))
        .unwrap();
        let statement = &revised.statements[0];
        assert_eq!(statement.binds.get(8), written.map(text).as_ref());
        let sql = match written {
            Some(_) => sql::OPTION_WITH_APPLICABILITY,
            None => sql::OPTION,
        };
        assert_eq!(statement.sql, sql);
    }

    // A number binds as its text, and its items are found by the Dimension.
    let numbered = plan(&fact(
        "catalog.dimension.option-revised",
        "catalog.dimension-d",
        json!({"optionId": 7, "code": "c", "label": "L"}),
    ));
    assert_eq!(numbered.unwrap().refresh, Refresh::Dimension("d".into()));

    let reordered = plan(&fact(
        "catalog.dimension.options-reordered",
        "catalog.dimension-d",
        json!({"optionIds": ["a", "b", "a"]}),
    ))
    .unwrap();
    let orders: Vec<_> = reordered
        .statements
        .iter()
        .map(|s| (s.binds[3].clone(), s.binds[0].clone()))
        .collect();
    assert_eq!(orders, [(text("a"), text("2")), (text("b"), text("1"))]);
}

#[test]
fn plans_contents_lines_with_display_names_and_provenance_defaults() {
    let planned = plan(&fact(
        "catalog.product-contents.resolved",
        "catalog.product-contents-x",
        json!({
            "containerCatalogItemId": "c",
            "containerProductId": null,
            "resolvedFactHash": "h",
            "resolverVersion": 2,
            "resolvedAt": "2026-01-01T00:00:00.000Z",
            "lines": [{"lineId": "l", "contentTypeId": "booster", "quantity": 36, "inclusionPolicyDisplayName": ""}]
        }),
    ))
    .unwrap();
    assert_eq!(planned.statements.len(), 2);
    assert_eq!(planned.statements[0].binds, [text("c"), Bind::Null]);
    let line = &planned.statements[1].binds;
    assert_eq!(line[7], text("36"));
    assert_eq!(
        line[9],
        text(r#"{"defaultLocale":"en","values":{"en":"booster"}}"#)
    );
    assert_eq!(line[11], Bind::Null);
    assert_eq!(line[12], text("{}"));
    assert_eq!(line[16], text("2"));
    assert_eq!(planned.refresh, Refresh::None);
    assert_eq!(
        plan(&fact(
            "catalog.product-contents.resolved",
            "catalog.product-contents-x",
            json!({"lines": "ab"}),
        )),
        Err(Refusal::Payload("lines"))
    );
}

#[test]
fn quarantines_a_wrong_stream_and_ignores_unhandled_category_lifecycle() {
    assert_eq!(
        plan(&fact(
            "catalog.catalog-item.published",
            "catalog.items-x",
            json!({})
        )),
        Err(Refusal::WrongStream)
    );
    let ignored = plan(&fact(
        "catalog.category.archived",
        "catalog.category-c",
        json!({}),
    ))
    .unwrap();
    assert!(ignored.statements.is_empty());
    assert_eq!(ignored.refresh, Refresh::None);
    let revised = plan(&fact(
        "catalog.category.revised",
        "catalog.category-c",
        json!({"name": "Sets & Things"}),
    ))
    .unwrap();
    let slug = create_marketplace_slug(&[Some("Sets & Things")], "c");
    assert!(slug.starts_with("sets-and-things-c-"));
    assert_eq!(revised.statements[0].binds[1], text(&slug));
    assert_eq!(revised.refresh, Refresh::Category("c".into()));
    assert_eq!(revised.redirect.unwrap().entity_kind, "category");
}

#[test]
fn only_a_sound_option_event_may_take_over_a_refresh() {
    let given = |kind: &str, stream: &str, change: Value| {
        let mut option = json!({"optionId": "o", "code": "c", "label": "L"});
        for (key, value) in change.as_object().unwrap() {
            option[key] = value.clone();
        }
        fact(kind, stream, option)
    };
    let (added, revised, stream) = (
        "catalog.dimension.option-added",
        "catalog.dimension.option-revised",
        "catalog.dimension-d",
    );
    for (kind, change) in [
        (added, json!({})),
        (revised, json!({"displayOrder": 3, "numericValue": 9.5})),
        (
            revised,
            json!({"displayOrder": null, "numericValue": null, "appliesWhen": []}),
        ),
    ] {
        assert_eq!(stored_option(&given(kind, stream, change)), Some("o"));
    }
    for change in [
        json!({"optionId": 7}),
        json!({"code": null}),
        json!({"appliesWhen": {}}),
        json!({"appliesWhen": [null]}),
        json!({"appliesWhen": [{"dimensionId": 7}]}),
        json!({"appliesWhen": [{"dimensionId": "e", "optionIds": [7]}]}),
        json!({"label": "a\u{0}b"}),
        json!({"displayOrder": 1.5}),
        json!({"displayOrder": "1"}),
        json!({"displayOrder": 2_147_483_648_i64}),
        json!({"numericValue": "x"}),
    ] {
        let fact = given(revised, stream, change);
        assert_eq!(stored_option(&fact), None, "{}", fact.payload);
    }
    assert_eq!(
        stored_option(&given(revised, "catalog.other-d", json!({}))),
        None
    );
    assert_eq!(
        stored_option(&given(
            "catalog.dimension.options-reordered",
            stream,
            json!({})
        )),
        None
    );
}

#[test]
fn only_a_sound_blueprint_event_may_take_over_a_refresh() {
    let given = |kind: &str, payload: Value| {
        let kind = format!("catalog.blueprint.{kind}");
        refreshes_blueprint(&fact(&kind, "catalog.blueprint-b", payload))
    };
    let rules = |rule: Value| json!({ "dimensionRules": [rule] });
    for (kind, payload) in [
        ("revised", json!({"name": "B"})),
        ("published", json!({})),
        ("dimensions-set", json!({"dimensionRules": []})),
        (
            "dimensions-set",
            rules(json!({"dimensionId": "d", "allowedOptionIds": ["o"],
            "appliesWhen": [{"dimensionId": "e", "optionIds": ["p"]}]})),
        ),
        (
            "dimensions-set",
            rules(json!({"dimensionId": "d", "allowedOptionIds": null})),
        ),
        (
            "product-resolution-rules-set",
            json!({"canonicalDimensionOrder": ["d"]}),
        ),
    ] {
        assert!(given(kind, payload.clone()), "{kind} {payload}");
    }
    for (kind, payload) in [
        ("created", json!({"blueprintId": "b", "name": "B"})),
        ("revised", json!({"name": "a\u{0}b"})),
        ("dimensions-set", json!({})),
        ("dimensions-set", rules(Value::Null)),
        ("dimensions-set", rules(json!({"dimensionId": 7}))),
        (
            "dimensions-set",
            rules(json!({"dimensionId": "d", "allowedOptionIds": [7]})),
        ),
        (
            "dimensions-set",
            rules(json!({"dimensionId": "d", "appliesWhen": [null]})),
        ),
        ("product-resolution-rules-set", json!({})),
    ] {
        assert!(!given(kind, payload.clone()), "{kind} {payload}");
    }
    let elsewhere = fact("catalog.blueprint.published", "catalog.other-b", json!({}));
    assert!(!refreshes_blueprint(&elsewhere));
}

#[test]
fn orders_cascade_ids_by_utf16_code_units() {
    use std::cmp::Ordering::*;
    // U+1F600 is a surrogate pair (0xD83D...), below U+E000 and U+FFFD.
    assert_eq!(js_cmp("\u{1F600}", "\u{E000}"), Less);
    assert_eq!(js_cmp("\u{FFFD}", "\u{1F600}"), Greater);
    assert_eq!(js_cmp("a", "ab"), Less);
    assert_eq!(js_cmp("item-10", "item-9"), Less);
    // Rust's own order would put the supplementary character last.
    assert!("\u{1F600}" > "\u{E000}");
}
