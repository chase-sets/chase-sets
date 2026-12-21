use super::*;
use serde_json::json;

const STREAM: &str = "catalog.component-cmp_a";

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
/// detail page module's, gated on the source projections and not wrapped for
/// realtime invalidation.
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
      projectionName: "catalog-admin-component-detail-projection",
      handlers: afterCatalogSourceProjections(buildCatalogAdminComponentProjectionHandlers(deps.db), deps.db),
    }),"#
    ));
    assert_eq!(runtime.matches(PROJECTION).count(), 1);
}

/// The gate asks the projection that writes each kind's table about each
/// fact, on the handler's own database, and a miss is a dependency wait.
#[test]
fn the_gate_is_the_incumbents() {
    let gate = include_str!("../../../../../support/projection-support/source-projection-gate.ts");
    for line in [
        r#"  component: "catalog-component-projection","#,
        r#"  dimension: "catalog-dimension-projection","#,
        r#"  field: "catalog-field-projection","#,
        r#"const kind = eventType.split(".")[1] ?? "";"#,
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
    for kind in EVENT_TYPES {
        let key = source_projection_key(kind).unwrap();
        let family = kind.split('.').nth(1).unwrap();
        assert_eq!(key, format!("catalog-{family}-projection:catalog:v1"));
    }
    assert_eq!(source_projection_key("catalog.category.created"), None);
}

/// The statements are the incumbent's text, except the component read (see
/// `COMPONENT_SQL`), and each handler refreshes what `refresh` plans.
#[test]
fn the_statements_and_handlers_are_the_incumbents() {
    let page = include_str!("../../admin-projection.ts");
    for sql in [
        DELETE_SQL,
        UPSERT_SQL,
        BY_FIELD_SQL,
        BY_DIMENSION_SQL,
        BY_CHOICE_SQL,
    ] {
        assert_eq!(page.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(page.matches("db.query").count(), 6);
    assert_eq!(
        page.matches("`SELECT * FROM catalog_components WHERE component_id = $1`, [")
            .count(),
        1
    );
    let support = include_str!("../../../../../support/projection-support/read-model-support.ts");
    assert_eq!(support.matches(&format!("`{DEPENDENCIES_SQL}`")).count(), 1);
    // The option members appear again in `loadChoiceCodeMap`.
    for (line, count) in [
        (
            "[ids.componentIds ?? [], ids.fieldIds ?? [], ids.dimensionIds ?? [], ids.optionIds ?? []],",
            1,
        ),
        (
            "} else if (row.code !== null && row.display_order !== null) {",
            1,
        ),
        ("label: row.name,", 1),
        ("displayOrder: row.display_order,", 2),
        ("numericValue: row.numeric_value,", 2),
    ] {
        assert_eq!(support.matches(line).count(), count, "{line}");
    }
    let mirror =
        include_str!("../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts");
    assert!(mirror.contains("return Array.isArray(value) ? (value as T[]) : [];"));
    for (line, count) in [
        (
            "const fieldRules = asArray<FieldRule>(component.field_rules);",
            1,
        ),
        (
            "const dimensionRules = asArray<DimensionRule>(component.dimension_rules);",
            1,
        ),
        (
            "fieldName: fieldNames.get(rule.fieldId) ?? rule.fieldId,",
            1,
        ),
        (
            "dimensionName: dimensionNames.get(rule.dimensionId) ?? rule.dimensionId,",
            1,
        ),
        (
            "dimensionName: dimensionNames.get(clause.dimensionId) ?? clause.dimensionId,",
            1,
        ),
        ("required: rule.required,", 2),
        (
            "allowedOptions: (rule.allowedOptionIds ?? []).map((optionId) => {",
            1,
        ),
        (
            "appliesWhen: (rule.appliesWhen ?? []).map((clause) => ({",
            1,
        ),
        ("optionIds: clause.optionIds ?? [],", 1),
        ("options: (clause.optionIds ?? []).map((optionId) => {", 1),
        ("code: option?.code ?? optionId,", 2),
        ("label: option?.label ?? option?.code ?? optionId,", 2),
        ("displayOrder: option?.displayOrder,", 2),
        ("numericValue: option?.numericValue,", 2),
        ("JSON.stringify(component.name_i18n),", 1),
        ("JSON.stringify(component.description_i18n),", 1),
        ("JSON.stringify(namedFieldRules),", 1),
        ("JSON.stringify(namedDimensionRules),", 1),
        ("component.updated_at,", 1),
        ("[JSON.stringify([{ fieldId }])],", 1),
        ("[JSON.stringify([{ dimensionId }]), dimensionId],", 1),
        ("[optionId],", 1),
        (
            r#"const COMPONENT_STREAM_PREFIX = "catalog.component-";"#,
            1,
        ),
        (
            r#"const DIMENSION_STREAM_PREFIX = "catalog.dimension-";"#,
            1,
        ),
        (r#"const FIELD_STREAM_PREFIX = "catalog.field-";"#, 1),
    ] {
        assert_eq!(page.matches(line).count(), count, "{line}");
    }
    assert_eq!(COMPONENT_STREAM_PREFIX, "catalog.component-");
    assert_eq!(DIMENSION_STREAM_PREFIX, "catalog.dimension-");
    assert_eq!(FIELD_STREAM_PREFIX, "catalog.field-");
    // Each handler's one call, which `refresh` plans for its type.
    for kind in EVENT_TYPES {
        let opening = format!("    \"{kind}\": async (event) => {{\n      await ");
        assert_eq!(page.matches(&opening).count(), 1, "{kind}");
        let start = page.find(&opening).unwrap() + opening.len();
        let call = &page[start..start + page[start..].find(";\n").unwrap()];
        let stream =
            |f: &str, prefix: &str| format!("{f}(extractIdFromStreamId(event.streamId, {prefix}))");
        let expected = if kind == COMPONENT_CREATED {
            "refreshCatalogAdminComponentDetailPage(db, event.data.componentId as string)".into()
        } else if kind.starts_with("catalog.component.") {
            "refreshCatalogAdminComponentDetailPage(db, extractIdFromStreamId(event.streamId, COMPONENT_STREAM_PREFIX))".into()
        } else if kind == FIELD_CREATED {
            "refreshFieldDependents(event.data.fieldId as string)".into()
        } else if kind.starts_with("catalog.field.") {
            stream("refreshFieldDependents", "FIELD_STREAM_PREFIX")
        } else if OPTION_TYPES.contains(&kind) {
            "refreshOptionDependents(event.data.optionId as string)".into()
        } else if kind == DIMENSION_CREATED {
            "refreshDimensionDependents(event.data.dimensionId as string)".into()
        } else {
            stream("refreshDimensionDependents", "DIMENSION_STREAM_PREFIX")
        };
        assert_eq!(call, expected, "{kind}");
    }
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
        refresh(&fact("catalog.component.viewed", STREAM, json!({}))),
        Ok(None)
    );
}

#[test]
fn component_facts_refresh_one_page() {
    let created = |payload| refresh(&fact(COMPONENT_CREATED, "elsewhere", payload));
    assert_eq!(
        created(json!({"componentId": "cmp_b"})),
        Ok(Some(Refresh::Component(Some("cmp_b".into()))))
    );
    assert_eq!(
        created(json!({"componentId": 7})),
        Ok(Some(Refresh::Component(Some("7".into()))))
    );
    assert_eq!(created(json!({})), Ok(Some(Refresh::Component(None))));
    assert_eq!(
        created(json!({"componentId": ["c"]})),
        Err(Stop::ArrayBind("componentId"))
    );
    assert_eq!(
        created(json!({"componentId": {"c": 1}})),
        Err(Stop::ObjectBind("componentId"))
    );
    for kind in EVENT_TYPES
        .iter()
        .filter(|k| k.starts_with("catalog.component.") && **k != COMPONENT_CREATED)
    {
        assert_eq!(
            refresh(&fact(kind, STREAM, json!({"componentId": ["ignored"]}))),
            Ok(Some(Refresh::Component(Some("cmp_a".into()))))
        );
        assert_eq!(
            refresh(&fact(kind, "catalog.componentx-cmp_a", json!({}))),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn field_and_dimension_facts_refresh_their_dependents() {
    let field = |kind, stream, payload| refresh(&fact(kind, stream, payload));
    assert_eq!(
        field(FIELD_CREATED, "x", json!({"fieldId": "fld_a"})),
        Ok(Some(Refresh::Field(r#"[{"fieldId":"fld_a"}]"#.into())))
    );
    // An undefined id contains every component with an object rule.
    assert_eq!(
        field(FIELD_CREATED, "x", json!({})),
        Ok(Some(Refresh::Field("[{}]".into())))
    );
    assert_eq!(
        field(FIELD_CREATED, "x", json!({"fieldId": 1.50})),
        Ok(Some(Refresh::Field(r#"[{"fieldId":1.5}]"#.into())))
    );
    assert_eq!(
        field("catalog.field.archived", "catalog.field-f\"q", json!({})),
        Ok(Some(Refresh::Field(r#"[{"fieldId":"f\"q"}]"#.into())))
    );
    assert_eq!(
        field("catalog.field.archived", "catalog.fields-f", json!({})),
        Err(Stop::Poison)
    );
    assert_eq!(
        field(DIMENSION_CREATED, "x", json!({"dimensionId": "dim_a"})),
        Ok(Some(Refresh::Dimension(
            r#"[{"dimensionId":"dim_a"}]"#.into(),
            Some("dim_a".into())
        )))
    );
    assert_eq!(
        field(DIMENSION_CREATED, "x", json!({"dimensionId": null})),
        Ok(Some(Refresh::Dimension(
            r#"[{"dimensionId":null}]"#.into(),
            None
        )))
    );
    assert_eq!(
        field(DIMENSION_CREATED, "x", json!({"dimensionId": ["d"]})),
        Err(Stop::ArrayBind("dimensionId"))
    );
    for kind in [
        "catalog.dimension.revised",
        "catalog.dimension.options-reordered",
        "catalog.dimension.archived",
    ] {
        assert_eq!(
            field(kind, "catalog.dimension-dim_b", json!({"optionId": "o"})),
            Ok(Some(Refresh::Dimension(
                r#"[{"dimensionId":"dim_b"}]"#.into(),
                Some("dim_b".into())
            )))
        );
        assert_eq!(
            field(kind, "catalog.field-dim_b", json!({})),
            Err(Stop::Poison)
        );
    }
    for kind in OPTION_TYPES {
        // The option handlers never read the stream.
        assert_eq!(
            field(kind, "elsewhere", json!({"optionId": "opt_a"})),
            Ok(Some(Refresh::Choice(Some("opt_a".into()))))
        );
        assert_eq!(
            field(kind, "elsewhere", json!({"optionId": true})),
            Ok(Some(Refresh::Choice(Some("true".into()))))
        );
        assert_eq!(
            field(kind, "elsewhere", json!({"optionId": {"o": 1}})),
            Err(Stop::ObjectBind("optionId"))
        );
    }
}

fn read(fields: Value, dimensions: Value) -> Result<Rules, Stop> {
    Rules::read(Some(&fields.to_string()), Some(&dimensions.to_string()))
}

#[test]
fn rule_lists_read_as_as_array_does() {
    let empty = Rules {
        fields: vec![],
        dimensions: vec![],
    };
    assert_eq!(Rules::read(None, None), Ok(empty));
    let odd = read(json!({"fieldId": "f"}), json!("x")).unwrap();
    assert!(odd.fields.is_empty() && odd.dimensions.is_empty());
    assert_eq!(Rules::read(Some("{"), None), Err(Stop::Rules));
    // What the incumbent throws on before it writes.
    for (fields, dimensions) in [
        (json!([null]), json!([])),
        (json!([]), json!([null])),
        (json!([]), json!([{"allowedOptionIds": "o"}])),
        (json!([]), json!([{"allowedOptionIds": {"o": 1}}])),
        (json!([]), json!([{"appliesWhen": 1}])),
        (json!([]), json!([{"appliesWhen": [null]}])),
        (json!([]), json!([{"appliesWhen": [{"optionIds": "o"}]}])),
    ] {
        assert_eq!(read(fields, dimensions), Err(Stop::Rules));
    }
    // Primitive rules and clauses read as rules with no members.
    let primitive = read(json!(["f", 1, []]), json!([true, {"appliesWhen": ["c"]}])).unwrap();
    assert_eq!(
        primitive.ids(),
        Ok(Ids {
            components: vec![],
            fields: vec![None, None, None],
            dimensions: vec![None, None, None],
            options: vec![],
        })
    );
    let names = Dependencies::default();
    assert_eq!(
        primitive.named(&names),
        Ok((
            "[{},{},{}]".into(),
            r#"[{"allowedOptions":[],"appliesWhen":[]},{"allowedOptions":[],"appliesWhen":[{"optionIds":[],"options":[]}]}]"#.into()
        ))
    );
}

#[test]
fn ids_bind_as_node_postgres_sends_array_members() {
    let rules = read(
        json!([{"fieldId": "f_a"}, {"fieldId": 2}, {"fieldId": null}]),
        json!([{
            "dimensionId": "d_a",
            "allowedOptionIds": ["o_a", false, null],
            "appliesWhen": [{"dimensionId": "d_b", "optionIds": ["o_b"]}, {"dimensionId": "d_c"}],
        }]),
    )
    .unwrap();
    let s = |v: &str| Some(v.to_owned());
    assert_eq!(
        rules.ids(),
        Ok(Ids {
            components: vec![],
            fields: vec![s("f_a"), s("2"), None],
            dimensions: vec![s("d_a"), s("d_b"), s("d_c")],
            options: vec![s("o_a"), s("false"), None, s("o_b")],
        })
    );
    for (fields, dimensions) in [
        (json!([{"fieldId": ["f"]}]), json!([])),
        (json!([]), json!([{"dimensionId": {"d": 1}}])),
        (json!([]), json!([{"allowedOptionIds": [["o"]]}])),
        (
            json!([]),
            json!([{"appliesWhen": [{"optionIds": [{"o": 1}]}]}]),
        ),
    ] {
        assert_eq!(read(fields, dimensions).unwrap().ids(), Err(Stop::Rules));
    }
}

#[test]
fn named_rules_are_the_incumbents_json() {
    let mut names = Dependencies::default();
    names.add(
        Some("component"),
        "c".into(),
        Some("C".into()),
        None,
        None,
        None,
    );
    names.add(
        Some("field"),
        "f_a".into(),
        Some("Field A".into()),
        None,
        None,
        None,
    );
    names.add(Some("field"), "f_n".into(), None, None, None, None);
    names.add(
        Some("dimension"),
        "d_a".into(),
        Some("Dim A".into()),
        None,
        None,
        None,
    );
    names.add(
        Some("option"),
        "o_a".into(),
        Some("Small".into()),
        Some("s".into()),
        Some(2),
        Some(1.25),
    );
    // A null label falls back to the code; a null or non-finite value is null.
    names.add(
        Some("option"),
        "o_b".into(),
        None,
        Some("b".into()),
        Some(0),
        None,
    );
    names.add(
        Some("option"),
        "o_c".into(),
        Some("C".into()),
        Some("c".into()),
        Some(1),
        Some(f64::NAN),
    );
    // A row without a code or order is skipped; a later row replaces.
    names.add(
        Some("option"),
        "o_d".into(),
        Some("D".into()),
        None,
        Some(1),
        None,
    );
    names.add(
        Some("option"),
        "o_e".into(),
        Some("old".into()),
        Some("e".into()),
        Some(1),
        None,
    );
    names.add(
        Some("option"),
        "o_e".into(),
        Some("new".into()),
        Some("e".into()),
        Some(9),
        Some(1e21),
    );
    let rules = read(
        json!([
            {"fieldId": "f_a", "required": true, "extra": 1},
            {"fieldId": "f_n", "required": 1.0},
            {"fieldId": "f_missing"},
            {"fieldId": 3, "required": null},
        ]),
        json!([{
            "dimensionId": "d_a",
            "required": false,
            "allowedOptionIds": ["o_a", "o_b", "o_c", "o_d", "o_e", 5, null],
            "appliesWhen": [
                {"dimensionId": "d_x", "optionIds": ["o_a"]},
                {"dimensionId": "d_a"},
            ],
        }, {"dimensionId": "d_none", "allowedOptionIds": null, "appliesWhen": null}]),
    )
    .unwrap();
    assert_eq!(names.components.get("c"), Some(&Some("C".to_owned())));
    let (fields, dimensions) = rules.named(&names).unwrap();
    assert_eq!(
        fields,
        r#"[{"fieldId":"f_a","fieldName":"Field A","required":true},{"fieldId":"f_n","fieldName":"f_n","required":1},{"fieldId":"f_missing","fieldName":"f_missing"},{"fieldId":3,"fieldName":3,"required":null}]"#
    );
    let small = json!({"optionId": "o_a", "code": "s", "label": "Small", "displayOrder": 2, "numericValue": 1.25});
    assert_eq!(
        serde_json::from_str::<Value>(&dimensions).unwrap(),
        json!([{
            "dimensionId": "d_a",
            "dimensionName": "Dim A",
            "required": false,
            "allowedOptions": [
                small,
                {"optionId": "o_b", "code": "b", "label": "b", "displayOrder": 0, "numericValue": null},
                {"optionId": "o_c", "code": "c", "label": "C", "displayOrder": 1, "numericValue": null},
                {"optionId": "o_d", "code": "o_d", "label": "o_d"},
                {"optionId": "o_e", "code": "e", "label": "new", "displayOrder": 9, "numericValue": 1e21},
                {"optionId": 5, "code": 5, "label": 5},
                {"optionId": null, "code": null, "label": null},
            ],
            "appliesWhen": [
                {"dimensionId": "d_x", "dimensionName": "d_x", "optionIds": ["o_a"], "options": [small]},
                {"dimensionId": "d_a", "dimensionName": "Dim A", "optionIds": [], "options": []},
            ],
        }, {"dimensionId": "d_none", "dimensionName": "d_none", "allowedOptions": [], "appliesWhen": []}])
    );
    // Numbers as JavaScript writes them.
    assert!(dimensions.contains(r#""numericValue":1e+21"#));
}

#[test]
fn containment_is_json_stringify_of_one_member() {
    assert_eq!(containment("fieldId", None), "[{}]");
    assert_eq!(
        containment("fieldId", Some(&json!({"a": [2.0]}))),
        r#"[{"fieldId":{"a":[2]}}]"#
    );
}
