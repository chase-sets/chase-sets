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
fn a_replacement_binds_the_item_and_the_whole_list() {
    let products = json!([
        {"productId": "ci_1::d1:o1", "selectedOptions": [{"dimensionId": "d1", "optionId": "o1"}], "unitWeightOunces": 0.5},
        {"productId": "ci_1::", "measureVersion": "p:v1", "selectedOptions": null}
    ]);
    let plan = |item: Option<Value>, products: Value| replacement(item.as_ref(), Some(&products));
    assert_eq!(
        plan(Some(json!("ci_1")), products),
        Ok(Replacement {
            item: Some("ci_1".into()),
            products: r#"[{"productId":"ci_1::d1:o1","selectedOptions":[{"dimensionId":"d1","optionId":"o1"}],"unitWeightOunces":0.5},{"measureVersion":"p:v1","productId":"ci_1::","selectedOptions":null}]"#.into(),
        })
    );
    // No products: the statement empties the item's row, if it has one.
    for (item, bound) in [(None, None), (Some(json!(7)), Some("7".to_owned()))] {
        assert_eq!(
            plan(item, json!([])),
            Ok(Replacement {
                item: bound,
                products: "[]".into(),
            })
        );
    }
}

#[test]
fn a_throw_quarantines_before_any_refused_bind() {
    let item = json!({"id": 1});
    for products in [
        None,
        Some(json!(null)),
        Some(json!(1)),
        Some(json!("")),
        Some(json!("ab")),
        Some(json!({})),
    ] {
        assert_eq!(
            replacement(Some(&item), products.as_ref()),
            Err(Stop::Poison("products are no list"))
        );
    }
    for product in [
        json!(null),
        json!(true),
        json!("a"),
        json!([]),
        json!({"productId": "p"}),
    ] {
        assert_eq!(
            replacement(
                Some(&item),
                Some(&json!([{"productId": "q", "selectedOptions": []}, product]))
            ),
            Err(Stop::Poison("a product has no selected options"))
        );
    }
}

#[test]
fn an_array_or_object_item_stalls() {
    assert_eq!(
        replacement(Some(&json!(["ci"])), Some(&json!([]))),
        Err(Stop::ArrayBind("catalogItemId"))
    );
    assert_eq!(
        replacement(Some(&json!({"id": "ci"})), Some(&json!([]))),
        Err(Stop::ObjectBind("catalogItemId"))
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

/// The statement is the incumbent's text, with its binds in order, after its one refusal.
#[test]
fn the_statement_is_the_incumbent_text() {
    let runtime = include_str!("../../../api/runtime.ts");
    assert_eq!(runtime.matches("catalog_item_product_measures").count(), 2);
    assert!(!runtime.contains("catalog_resolved_product_measures"));
    assert!(runtime.contains(&format!(
        r#"  for (const measure of resolvedProducts) {{
    // The row would say of such a product that it has no options.
    if (measure.selectedOptions === undefined) {{
      throw new Error(`A product of Catalog Item ${{catalogItemId}} has no selected options.`);
    }}
  }}
  await db.query(
    `{ITEM_INSERT_SQL}`,
    [catalogItemId, JSON.stringify(resolvedProducts)],
  );
}}
"#
    )));
}
