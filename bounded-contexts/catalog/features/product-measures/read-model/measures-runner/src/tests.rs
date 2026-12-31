use super::*;
use serde_json::json;

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        position: 1,
        id: "evt_1".into(),
        stream: "catalog.product-measures-ci_1".into(),
        version: 1,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-20T00:00:00.000Z".into(),
        occurred_at: "2026-12-20T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn values(statement: &Statement) -> Vec<Option<&str>> {
    statement.values.iter().map(Option::as_deref).collect()
}

#[test]
fn only_its_three_types_are_subscribed_and_a_non_object_stalls() {
    for kind in EVENT_TYPES {
        assert_eq!(subscribed(&fact(kind, json!({}))), Ok(true));
        assert_eq!(subscribed(&fact(kind, json!([]))), Err(Stop::Data));
        assert_eq!(subscribed(&fact(kind, Value::Null)), Err(Stop::Data));
    }
    assert_eq!(
        subscribed(&fact("catalog.catalog-item.published", json!(1))),
        Ok(false)
    );
}

#[test]
fn a_replacement_deletes_the_item_upserts_each_product_in_order_then_replaces_the_item_row() {
    let products = json!([
        {"productId": "ci_1::d1:o1", "selectedOptions": [{"dimensionId": "d1", "optionId": "o1"}], "unitWeightOunces": 0.5},
        {"productId": "ci_1::", "measureVersion": "p:v1"}
    ]);
    let plan = replacement(Some(&json!("ci_1")), Some(&products)).unwrap();
    assert_eq!(plan.len(), 3 + ITEM_STATEMENTS);
    assert_eq!(plan[0].sql, DELETE_SQL);
    assert_eq!(values(&plan[0]), [Some("ci_1")]);
    assert_eq!(plan[1].sql, UPSERT_SQL);
    assert_eq!(
        values(&plan[1]),
        [
            Some("ci_1::d1:o1"),
            Some("ci_1"),
            Some(r#"[{"dimensionId":"d1","optionId":"o1"}]"#),
            Some(
                r#"{"productId":"ci_1::d1:o1","selectedOptions":[{"dimensionId":"d1","optionId":"o1"}],"unitWeightOunces":0.5}"#
            ),
        ]
    );
    // A missing selectedOptions is JSON.stringify(undefined): NULL.
    assert_eq!(
        values(&plan[2]),
        [
            Some("ci_1::"),
            Some("ci_1"),
            None,
            Some(r#"{"measureVersion":"p:v1","productId":"ci_1::"}"#),
        ]
    );
    // The item's one row last, from the whole list as JSON.stringify writes it.
    assert_eq!(plan[3].sql, ITEM_DELETE_SQL);
    assert_eq!(values(&plan[3]), [Some("ci_1")]);
    assert_eq!(plan[4].sql, ITEM_INSERT_SQL);
    assert_eq!(
        values(&plan[4]),
        [
            Some("ci_1"),
            Some(
                r#"[{"productId":"ci_1::d1:o1","selectedOptions":[{"dimensionId":"d1","optionId":"o1"}],"unitWeightOunces":0.5},{"measureVersion":"p:v1","productId":"ci_1::"}]"#
            ),
        ]
    );
}

#[test]
fn the_products_of_a_card_are_one_batch_unless_one_is_named_twice() {
    let sizes = |ids: &[Value]| {
        let products: Vec<Value> = ids.iter().map(|id| json!({ "productId": id })).collect();
        let plan = replacement(Some(&json!("ci_1")), Some(&json!(products))).unwrap();
        batches(&plan[1..plan.len() - ITEM_STATEMENTS])
            .map(<[_]>::len)
            .collect::<Vec<_>>()
    };
    let named = |n: usize| (0..n).map(|i| json!(format!("p{i}"))).collect::<Vec<_>>();
    assert!(sizes(&[]).is_empty());
    assert_eq!(sizes(&named(1)), [1]);
    assert_eq!(sizes(&named(85)), [85]);
    assert_eq!(sizes(&named(1001)), [500, 500, 1]);
    let mut twice = named(3);
    twice.push(json!("p0"));
    assert_eq!(sizes(&twice), [1, 1, 1, 1]);
    // A number and its text are one product. Those without an id are refused as rows.
    assert_eq!(sizes(&[json!(7), json!("7")]), [1, 1]);
    assert_eq!(sizes(&[Value::Null, Value::Null]), [2]);
}

/// One statement for several products writes the columns, and changes the ones, that the
/// statement for one product does.
#[test]
fn the_batch_writes_what_the_single_upsert_does() {
    let parts = |sql: &'static str, from: &str| {
        let (columns, rest) = sql.split_once(from).unwrap();
        let (_, conflict) = rest.split_once("ON CONFLICT").unwrap();
        (columns, conflict)
    };
    assert_eq!(parts(BATCH_SQL, ") SELECT"), parts(UPSERT_SQL, ") VALUES"));
}

#[test]
fn an_empty_or_missing_item_still_deletes_and_writes_what_it_binds() {
    let plan = replacement(None, Some(&json!([]))).unwrap();
    assert_eq!(plan.len(), 1 + ITEM_STATEMENTS);
    assert_eq!(values(&plan[0]), [None]);
    // No products: the item's row is removed and the insert finds nothing to write.
    assert_eq!(values(&plan[1]), [None]);
    assert_eq!(values(&plan[2]), [None, Some("[]")]);
    let plan = replacement(Some(&json!(7)), Some(&json!([{"productId": 8}]))).unwrap();
    assert_eq!(values(&plan[0]), [Some("7")]);
    assert_eq!(
        values(&plan[1]),
        [Some("8"), Some("7"), None, Some(r#"{"productId":8}"#)]
    );
    assert_eq!(values(&plan[2]), [Some("7")]);
    assert_eq!(values(&plan[3]), [Some("7"), Some(r#"[{"productId":8}]"#)]);
}

#[test]
fn a_string_iterates_its_code_points_and_a_primitive_product_has_no_members() {
    let plan = replacement(Some(&json!("ci_1")), Some(&json!("aé"))).unwrap();
    assert_eq!(plan.len(), 3 + ITEM_STATEMENTS);
    assert_eq!(values(&plan[1]), [None, Some("ci_1"), None, Some(r#""a""#)]);
    assert_eq!(values(&plan[2]), [None, Some("ci_1"), None, Some(r#""é""#)]);
    assert_eq!(values(&plan[4]), [Some("ci_1"), Some(r#"["a","é"]"#)]);
    let plan = replacement(Some(&json!("ci_1")), Some(&json!([true, 2]))).unwrap();
    assert_eq!(values(&plan[1]), [None, Some("ci_1"), None, Some("true")]);
    assert_eq!(values(&plan[2]), [None, Some("ci_1"), None, Some("2")]);
    assert_eq!(
        replacement(None, Some(&json!(""))).unwrap().len(),
        1 + ITEM_STATEMENTS
    );
}

#[test]
fn a_throw_quarantines_before_any_refused_bind() {
    for products in [
        None,
        Some(json!(null)),
        Some(json!(1)),
        Some(json!(true)),
        Some(json!({})),
    ] {
        assert_eq!(
            replacement(Some(&json!({"id": 1})), products.as_ref()),
            Err(Stop::Poison("products are not iterable"))
        );
    }
    assert_eq!(
        replacement(
            Some(&json!(["ci"])),
            Some(&json!([{"productId": {"x": 1}}, null]))
        ),
        Err(Stop::Poison("a product is null"))
    );
}

#[test]
fn an_array_or_object_bound_as_text_stalls() {
    assert_eq!(
        replacement(Some(&json!(["ci"])), Some(&json!([]))),
        Err(Stop::ArrayBind("catalogItemId"))
    );
    assert_eq!(
        replacement(Some(&json!({"id": "ci"})), Some(&json!([]))),
        Err(Stop::ObjectBind("catalogItemId"))
    );
    assert_eq!(
        replacement(Some(&json!("ci")), Some(&json!([{"productId": ["p"]}]))),
        Err(Stop::ArrayBind("productId"))
    );
    assert_eq!(
        replacement(Some(&json!("ci")), Some(&json!([{"productId": {"p": 1}}]))),
        Err(Stop::ObjectBind("productId"))
    );
}

#[test]
fn the_replay_identity_matches_the_worker_graph() {
    assert_eq!(
        REPLAY.checkpoint,
        "catalog-product-measures-projection:catalog:v1"
    );
    assert_eq!(
        REPLAY.lease,
        "projection-group:catalog.catalog-product-measures-projection"
    );
    assert_eq!(
        REPLAY.subscription,
        "catalog.catalog-product-measures-projection"
    );
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    assert_eq!(STREAM_PREFIXES, ["catalog."]);
}

/// The replay is the incumbent subscription as Catalog's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    assert!(REPLAY.valid());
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

/// Catalog defines the group in code: revision 1, no owned tables, and a
/// reset that deletes only this subscription's staged parts. The API's
/// handler set is the shared publication staging around
/// `replaceResolvedProductMeasures`, under this subscription's checkpoint.
#[test]
fn the_group_and_handler_set_are_the_incumbents() {
    assert_eq!(REPLAY.revision, 1);
    let index = include_str!("../../../../../index.ts");
    assert_eq!(index.matches(r#"    {
      projectionName: catalogProductMeasureSubscription.projectionName,
      projectionRevision: 1,
      sourceContextNames: ["catalog"],
      ownedTables: [],
      requiredDuringBootstrap: false,
      reset: defineBcProjectionGroupReset(async (db: PgQueryable) => {
        await resetProductMeasurePublicationParts(db, createCheckpointKey(catalogProductMeasureSubscription));
      }),
    },"#).count(), 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"export const catalogProductMeasureSubscription = {
  projectionName: "catalog-product-measures-projection",
  sourceContextName: "catalog",
  subscriptionVersion: 1,
} as const;"#
    ));
    assert!(runtime.contains(r#"      createProjectionHandlerSet({
        projectionName: catalogProductMeasureSubscription.projectionName,
        handlers: {
          ...buildProductMeasurePublicationHandlers(
            deps.db,
            measurePublicationCheckpointKey,
            async (event, context) => {
              const data = event.data as { catalogItemId: string; products: ProductMeasureSnapshot[] };
              await replaceResolvedProductMeasures(
                resolveProjectionDb(context, deps.db),
                data.catalogItemId,
                data.products,
              );
            },
          ),
        },
      }),"#));
    assert!(runtime.contains(
        "const measurePublicationCheckpointKey = createCheckpointKey(catalogProductMeasureSubscription);"
    ));
}

/// The statements are the incumbent's text, with their binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let runtime = include_str!("../../../api/runtime.ts");
    for sql in [DELETE_SQL, UPSERT_SQL, ITEM_DELETE_SQL, ITEM_INSERT_SQL] {
        assert_eq!(runtime.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(
        runtime.matches("catalog_resolved_product_measures").count(),
        2
    );
    assert_eq!(
        runtime.matches("catalog_item_product_measures").count(),
        2
    );
    assert!(runtime.contains(&format!("await db.query(`{DELETE_SQL}`, [catalogItemId]);")));
    assert!(runtime.contains(
        "[measure.productId, catalogItemId, JSON.stringify(measure.selectedOptions), JSON.stringify(measure)],"
    ));
    assert!(runtime.contains("for (const measure of resolvedProducts) {"));
    // The item's one row follows the products, from the products the loop iterated.
    let at = |text: &str| runtime.find(text).unwrap();
    let listed =
        at("  const written: ProductMeasureSnapshot[] = [];\n  for (const measure of resolvedProducts) {\n");
    let pushed = at("    written.push(measure);\n  }\n");
    let removed = at(&format!(
        "  await db.query(`{ITEM_DELETE_SQL}`, [catalogItemId]);\n"
    ));
    let inserted = at(&format!(
        "  await db.query(\n    `{ITEM_INSERT_SQL}`,\n    [catalogItemId, JSON.stringify(written)],\n  );\n}}\n"
    ));
    assert!(listed < pushed && pushed < removed && removed < inserted);
}
