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
fn a_replacement_deletes_the_item_then_upserts_each_product_in_order() {
    let products = json!([
        {"productId": "ci_1::d1:o1", "selectedOptions": [{"dimensionId": "d1", "optionId": "o1"}], "unitWeightOunces": 0.5},
        {"productId": "ci_1::", "measureVersion": "p:v1"}
    ]);
    let plan = replacement(Some(&json!("ci_1")), Some(&products)).unwrap();
    assert_eq!(plan.len(), 3);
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
}

#[test]
fn an_empty_or_missing_item_still_deletes_and_writes_what_it_binds() {
    let plan = replacement(None, Some(&json!([]))).unwrap();
    assert_eq!(plan.len(), 1);
    assert_eq!(values(&plan[0]), [None]);
    let plan = replacement(Some(&json!(7)), Some(&json!([{"productId": 8}]))).unwrap();
    assert_eq!(values(&plan[0]), [Some("7")]);
    assert_eq!(
        values(&plan[1]),
        [Some("8"), Some("7"), None, Some(r#"{"productId":8}"#)]
    );
}

#[test]
fn a_string_iterates_its_code_points_and_a_primitive_product_has_no_members() {
    let plan = replacement(Some(&json!("ci_1")), Some(&json!("aé"))).unwrap();
    assert_eq!(plan.len(), 3);
    assert_eq!(values(&plan[1]), [None, Some("ci_1"), None, Some(r#""a""#)]);
    assert_eq!(values(&plan[2]), [None, Some("ci_1"), None, Some(r#""é""#)]);
    let plan = replacement(Some(&json!("ci_1")), Some(&json!([true, 2]))).unwrap();
    assert_eq!(values(&plan[1]), [None, Some("ci_1"), None, Some("true")]);
    assert_eq!(values(&plan[2]), [None, Some("ci_1"), None, Some("2")]);
    assert_eq!(replacement(None, Some(&json!(""))).unwrap().len(), 1);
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
