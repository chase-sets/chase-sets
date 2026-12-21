use super::*;
use serde_json::json;

const STREAM: &str = "catalog.blueprint-bp_a";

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
      projectionName: "catalog-admin-blueprint-detail-projection",
      handlers: afterCatalogSourceProjections(buildCatalogAdminBlueprintProjectionHandlers(deps.db), deps.db),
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
        r#"  blueprint: "catalog-blueprint-projection","#,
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

/// The statements are the incumbent's text, except the blueprint read (see
/// `BLUEPRINT_SQL`), and each handler refreshes what `refresh` plans.
#[test]
fn the_statements_and_handlers_are_the_incumbents() {
    let page = include_str!("../../admin-projection.ts");
    for sql in [
        DELETE_SQL,
        UPSERT_SQL,
        BY_FIELD_SQL,
        BY_DIMENSION_SQL,
        BY_CHOICE_SQL,
        BY_COMPONENT_SQL,
    ] {
        assert_eq!(page.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(page.matches("db.query").count(), 7);
    assert_eq!(
        page.matches("`SELECT * FROM catalog_blueprints WHERE blueprint_id = $1`, [")
            .count(),
        1
    );
    let mirror =
        include_str!("../../../../../../../infrastructure/event-core-postgres/catalog-mirror.ts");
    assert!(mirror.contains("return Array.isArray(value) ? (value as T[]) : [];"));
    assert!(mirror.contains(
        "return asArray<unknown>(value).filter((entry): entry is string => typeof entry === \"string\");"
    ));
    // The rule assembly is the admin component detail page's, character for
    // character, so the shared `Rules` covers it.
    let component = include_str!("../../../../components/read-model/admin-projection.ts");
    let named = |source: &'static str| {
        let start = source.find("  const namedFieldRules = ").unwrap();
        let dimensions = start
            + source[start..]
                .find("  const namedDimensionRules = ")
                .unwrap();
        let end = dimensions + source[dimensions..].find("\n  }));\n").unwrap();
        &source[start..end]
    };
    assert_eq!(named(page), named(component));
    assert!(named(page).contains("const namedDimensionRules = "));
    assert!(named(page).ends_with("    })),"));
    for (line, count) in [
        (
            "const componentIds = asStringArray(blueprint.component_ids);",
            1,
        ),
        (
            "const fieldRules = asArray<FieldRule>(blueprint.field_rules);",
            1,
        ),
        (
            "const dimensionRules = asArray<DimensionRule>(blueprint.dimension_rules);",
            1,
        ),
        (
            "const canonicalDimensionOrder = asStringArray(blueprint.canonical_dimension_order);",
            1,
        ),
        ("...canonicalDimensionOrder,", 1),
        ("componentIds,", 1),
        ("name: componentNames.get(componentId) ?? componentId,", 1),
        (
            "dimensionName: dimensionNames.get(dimensionId) ?? dimensionId,",
            1,
        ),
        ("JSON.stringify(blueprint.name_i18n),", 1),
        ("JSON.stringify(blueprint.description_i18n),", 1),
        ("JSON.stringify(namedComponents),", 1),
        ("JSON.stringify(namedFieldRules),", 1),
        ("JSON.stringify(namedDimensionRules),", 1),
        ("JSON.stringify(namedCanonicalOrder),", 1),
        ("blueprint.updated_at,", 1),
        ("[JSON.stringify([{ fieldId }])],", 1),
        (
            "[JSON.stringify([{ dimensionId }]), JSON.stringify([dimensionId]), dimensionId],",
            1,
        ),
        ("[optionId],", 1),
        ("[JSON.stringify([componentId])],", 1),
        (
            r#"const BLUEPRINT_STREAM_PREFIX = "catalog.blueprint-";"#,
            1,
        ),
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
    assert_eq!(BLUEPRINT_STREAM_PREFIX, "catalog.blueprint-");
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
        let expected = if kind == BLUEPRINT_CREATED {
            "refreshCatalogAdminBlueprintDetailPage(db, event.data.blueprintId as string)".into()
        } else if kind.starts_with("catalog.blueprint.") {
            "refreshCatalogAdminBlueprintDetailPage(db, extractIdFromStreamId(event.streamId, BLUEPRINT_STREAM_PREFIX))".into()
        } else if kind == COMPONENT_CREATED {
            "refreshComponentDependents(event.data.componentId as string)".into()
        } else if kind.starts_with("catalog.component.") {
            stream("refreshComponentDependents", "COMPONENT_STREAM_PREFIX")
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
        refresh(&fact("catalog.blueprint.viewed", STREAM, json!({}))),
        Ok(None)
    );
}

#[test]
fn blueprint_facts_refresh_one_page() {
    let created = |payload| refresh(&fact(BLUEPRINT_CREATED, "elsewhere", payload));
    assert_eq!(
        created(json!({"blueprintId": "bp_b"})),
        Ok(Some(Refresh::Blueprint(Some("bp_b".into()))))
    );
    assert_eq!(
        created(json!({"blueprintId": 7})),
        Ok(Some(Refresh::Blueprint(Some("7".into()))))
    );
    assert_eq!(created(json!({})), Ok(Some(Refresh::Blueprint(None))));
    assert_eq!(
        created(json!({"blueprintId": ["b"]})),
        Err(Stop::ArrayBind("blueprintId"))
    );
    assert_eq!(
        created(json!({"blueprintId": {"b": 1}})),
        Err(Stop::ObjectBind("blueprintId"))
    );
    for kind in EVENT_TYPES
        .iter()
        .filter(|k| k.starts_with("catalog.blueprint.") && **k != BLUEPRINT_CREATED)
    {
        assert_eq!(
            refresh(&fact(kind, STREAM, json!({"blueprintId": ["ignored"]}))),
            Ok(Some(Refresh::Blueprint(Some("bp_a".into()))))
        );
        assert_eq!(
            refresh(&fact(kind, "catalog.blueprintx-bp_a", json!({}))),
            Err(Stop::Poison)
        );
    }
}

#[test]
fn dependency_facts_refresh_their_dependents() {
    let plan = |kind, stream, payload| refresh(&fact(kind, stream, payload));
    assert_eq!(
        plan(COMPONENT_CREATED, "x", json!({"componentId": "cmp_a"})),
        Ok(Some(Refresh::Component(r#"["cmp_a"]"#.into())))
    );
    // `JSON.stringify([undefined])` writes null, and an object id is
    // written whole rather than refused.
    assert_eq!(
        plan(COMPONENT_CREATED, "x", json!({})),
        Ok(Some(Refresh::Component("[null]".into())))
    );
    assert_eq!(
        plan(COMPONENT_CREATED, "x", json!({"componentId": {"a": 1.50}})),
        Ok(Some(Refresh::Component(r#"[{"a":1.5}]"#.into())))
    );
    assert_eq!(
        plan(
            "catalog.component.revised",
            "catalog.component-c\"q",
            json!({})
        ),
        Ok(Some(Refresh::Component(r#"["c\"q"]"#.into())))
    );
    assert_eq!(
        plan("catalog.component.revised", "catalog.field-c", json!({})),
        Err(Stop::Poison)
    );
    assert_eq!(
        plan(FIELD_CREATED, "x", json!({"fieldId": "fld_a"})),
        Ok(Some(Refresh::Field(r#"[{"fieldId":"fld_a"}]"#.into())))
    );
    assert_eq!(
        plan(FIELD_CREATED, "x", json!({})),
        Ok(Some(Refresh::Field("[{}]".into())))
    );
    assert_eq!(
        plan("catalog.field.archived", "catalog.field-fld_b", json!({})),
        Ok(Some(Refresh::Field(r#"[{"fieldId":"fld_b"}]"#.into())))
    );
    assert_eq!(
        plan(DIMENSION_CREATED, "x", json!({"dimensionId": "dim_a"})),
        Ok(Some(Refresh::Dimension(
            r#"[{"dimensionId":"dim_a"}]"#.into(),
            r#"["dim_a"]"#.into(),
            Some("dim_a".into())
        )))
    );
    assert_eq!(
        plan(DIMENSION_CREATED, "x", json!({})),
        Ok(Some(Refresh::Dimension(
            "[{}]".into(),
            "[null]".into(),
            None
        )))
    );
    assert_eq!(
        plan(DIMENSION_CREATED, "x", json!({"dimensionId": ["d"]})),
        Err(Stop::ArrayBind("dimensionId"))
    );
    for kind in EVENT_TYPES.iter().filter(|k| {
        k.starts_with("catalog.dimension.") && **k != DIMENSION_CREATED && !OPTION_TYPES.contains(k)
    }) {
        assert_eq!(
            plan(kind, "catalog.dimension-dim_b", json!({"dimensionId": "x"})),
            Ok(Some(Refresh::Dimension(
                r#"[{"dimensionId":"dim_b"}]"#.into(),
                r#"["dim_b"]"#.into(),
                Some("dim_b".into())
            )))
        );
        assert_eq!(
            plan(kind, "catalog.dimensionx-dim_b", json!({})),
            Err(Stop::Poison)
        );
    }
    for kind in OPTION_TYPES {
        assert_eq!(
            plan(kind, "anywhere", json!({"optionId": "opt_a"})),
            Ok(Some(Refresh::Choice(Some("opt_a".into()))))
        );
        assert_eq!(
            plan(kind, "anywhere", json!({})),
            Ok(Some(Refresh::Choice(None)))
        );
        assert_eq!(
            plan(kind, "anywhere", json!({"optionId": {"o": 1}})),
            Err(Stop::ObjectBind("optionId"))
        );
    }
}

#[test]
fn string_lists_read_as_as_string_array_does() {
    assert_eq!(strings(None), Ok(vec![]));
    assert_eq!(strings(Some("null")), Ok(vec![]));
    assert_eq!(strings(Some(r#"{"a":"b"}"#)), Ok(vec![]));
    assert_eq!(strings(Some(r#""cmp_a""#)), Ok(vec![]));
    assert_eq!(
        strings(Some(r#"["a", 1, null, ["b"], {"c": "d"}, "a"]"#)),
        Ok(vec!["a".to_owned(), "a".to_owned()])
    );
    assert_eq!(strings(Some("[1e999]")), Err(Stop::Rules));
}

fn sample() -> Blueprint {
    Blueprint::read(
        Some(r#"["cmp_a", 3, "cmp_missing"]"#),
        Some(r#"[{"fieldId": "fld_a", "required": true}]"#),
        Some(
            r#"[{"dimensionId": "dim_a", "required": false, "allowedOptionIds": ["opt_a"],
                "appliesWhen": [{"dimensionId": "dim_b", "optionIds": ["opt_b"]}]}]"#,
        ),
        Some(r#"["dim_b", "dim_c", false]"#),
    )
    .unwrap()
}

#[test]
fn ids_add_the_components_and_the_canonical_order() {
    let blueprint = sample();
    assert_eq!(blueprint.components, ["cmp_a", "cmp_missing"]);
    assert_eq!(blueprint.canonical, ["dim_b", "dim_c"]);
    let ids = blueprint.ids().unwrap();
    let some = |ids: &[&str]| {
        ids.iter()
            .map(|id| Some((*id).to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(ids.components, some(&["cmp_a", "cmp_missing"]));
    assert_eq!(ids.fields, some(&["fld_a"]));
    for id in ["dim_a", "dim_b", "dim_c"] {
        assert!(ids.dimensions.contains(&Some(id.to_owned())), "{id}");
    }
    assert!(ids.options.contains(&Some("opt_a".to_owned())));
    assert!(ids.options.contains(&Some("opt_b".to_owned())));
}

#[test]
fn named_lists_are_the_incumbents_json() {
    let blueprint = sample();
    let mut names = Dependencies::default();
    names.add(
        Some("component"),
        "cmp_a".into(),
        Some("Card".into()),
        None,
        None,
        None,
    );
    names.add(
        Some("field"),
        "fld_a".into(),
        Some("Grade".into()),
        None,
        None,
        None,
    );
    names.add(
        Some("dimension"),
        "dim_a".into(),
        Some("Finish".into()),
        None,
        None,
        None,
    );
    names.add(
        Some("dimension"),
        "dim_b".into(),
        Some("Language".into()),
        None,
        None,
        None,
    );
    names.add(
        None,
        "opt_a".into(),
        Some("Foil".into()),
        Some("foil".into()),
        Some(2),
        Some(1.5),
    );
    let [components, fields, dimensions, canonical] = blueprint.named(&names).unwrap();
    assert_eq!(
        components,
        r#"[{"componentId":"cmp_a","name":"Card"},{"componentId":"cmp_missing","name":"cmp_missing"}]"#
    );
    assert_eq!(
        fields,
        r#"[{"fieldId":"fld_a","fieldName":"Grade","required":true}]"#
    );
    // The page column is jsonb, so member order is not part of the result.
    let json = |text: &str| serde_json::from_str::<Value>(text).unwrap();
    assert_eq!(
        json(&dimensions),
        json(
            r#"[{"dimensionId":"dim_a","dimensionName":"Finish","required":false,"allowedOptions":[{"optionId":"opt_a","code":"foil","label":"Foil","displayOrder":2,"numericValue":1.5}],"appliesWhen":[{"dimensionId":"dim_b","dimensionName":"Language","optionIds":["opt_b"],"options":[{"optionId":"opt_b","code":"opt_b","label":"opt_b"}]}]}]"#
        )
    );
    assert_eq!(
        canonical,
        r#"[{"dimensionId":"dim_b","dimensionName":"Language"},{"dimensionId":"dim_c","dimensionName":"dim_c"}]"#
    );
    let empty = Blueprint::read(None, None, None, None).unwrap();
    assert_eq!(
        empty.named(&Dependencies::default()).unwrap(),
        ["[]", "[]", "[]", "[]"].map(String::from)
    );
}

#[test]
fn element_is_json_stringify_of_one_member() {
    assert_eq!(element(None), "[null]");
    assert_eq!(element(Some(&json!("a"))), r#"["a"]"#);
    assert_eq!(element(Some(&json!(1.0))), "[1]");
    assert_eq!(element(Some(&json!([1, "b"]))), r#"[[1,"b"]]"#);
}
