use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
        version: 3,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn plan(kind: &str, payload: Value) -> Result<Option<Statement>, Refusal> {
    statement(&fact(kind, payload))
}

fn values(kind: &str, payload: Value) -> Vec<Option<String>> {
    plan(kind, payload).unwrap().unwrap().values
}

fn some(values: &[Option<&str>]) -> Vec<Option<String>> {
    values.iter().map(|v| v.map(str::to_owned)).collect()
}

fn created() -> Value {
    json!({
        "itemId": "itm_1",
        "accountId": "acc_1",
        "catalogItemId": "cat_1",
        "productId": "prd_1",
        "selectedOptions": [{"dimensionId": "condition", "optionId": "nm"}],
        "gradedCard": {"grader": "PSA", "grade": 10},
        "storageLocationId": "loc_1",
        "totalQuantity": 4,
        "acquisitionCostAmount": "12.50",
        "acquisitionCostCurrencyCode": "USD",
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:inventory.{PROJECTION}")
    );
    assert_eq!(REPLAY.subscription, format!("inventory.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Inventory's worker graph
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
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(3));
}

/// The incumbent group declares a truncating reset over its own table;
/// Inventory's linked reset replaces the truncate, as this runner's does.
#[test]
fn the_group_declares_its_reset_and_table() {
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
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(RESET_DELETE, format!("DELETE FROM {}", OWNED_TABLES[0]));
    let index = include_str!("../../../../../index.ts");
    assert!(index.contains("\"inventory-item-projection\": resetInventoryItemProjection,"));
    assert!(index.contains(&format!("await db.query(`{RESET_LOCK}`);")));
}

/// The statements are the incumbent's text, so a change there fails here.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    for sql in [RESET_MISSING, CREATE, ADJUST, CLAIM] {
        assert!(source.contains(&format!("`{sql}`")), "{sql}");
    }
    for sql in [RESET_CHILDREN, RESET_DELETE] {
        assert!(source.contains(&format!("\"{sql}\"")), "{sql}");
    }
    // The one rejection the incumbent makes transient.
    assert!(source.contains(&format!("error.code === \"{}\"", MISSING_LOCATION.0)));
    assert!(source.contains(&format!("error.constraint === \"{}\"", MISSING_LOCATION.1)));
    let schema = include_str!("../../schema.ts");
    assert!(schema.contains(
        "  storage_location_id text NOT NULL REFERENCES inventory_storage_locations(storage_location_id),"
    ));
}

#[test]
fn a_creation_binds_its_options_card_cost_and_times() {
    let planned = plan(CREATED, created()).unwrap().unwrap();
    assert_eq!(planned.sql, CREATE);
    assert_eq!(planned.retry, Some(MISSING_LOCATION));
    assert_eq!(
        planned.values,
        some(&[
            Some("itm_1"),
            Some("acc_1"),
            Some("cat_1"),
            Some("prd_1"),
            Some(r#"[{"dimensionId":"condition","optionId":"nm"}]"#),
            Some(r#"{"grade":10,"grader":"PSA"}"#),
            Some("loc_1"),
            Some("4"),
            Some("3"),
            Some("12.50"),
            Some("USD"),
            Some(AT),
        ])
    );
}

/// Options that are not an array bind `[]`; a card that is not an object
/// (an array counts, as `typeof` says) binds NULL.
#[test]
fn options_and_card_follow_the_incumbent_shape_checks() {
    for (options, stored) in [
        (Some(json!({"a": 1})), "[]"),
        (Some(json!("nm")), "[]"),
        (Some(json!(null)), "[]"),
        (None, "[]"),
        (Some(json!([])), "[]"),
        (Some(json!([1e21, "x"])), r#"[1e+21,"x"]"#),
    ] {
        let mut data = created();
        match &options {
            Some(o) => data["selectedOptions"] = o.clone(),
            None => {
                data.as_object_mut().unwrap().remove("selectedOptions");
            }
        }
        assert_eq!(
            values(CREATED, data)[4].as_deref(),
            Some(stored),
            "{options:?}"
        );
    }
    for (card, stored) in [
        (Some(json!(null)), None),
        (Some(json!("PSA 10")), None),
        (Some(json!(10)), None),
        (Some(json!(false)), None),
        (None, None),
        (Some(json!([1, 2])), Some("[1,2]")),
        (Some(json!({})), Some("{}")),
    ] {
        let mut data = created();
        match &card {
            Some(c) => data["gradedCard"] = c.clone(),
            None => {
                data.as_object_mut().unwrap().remove("gradedCard");
            }
        }
        assert_eq!(values(CREATED, data)[5].as_deref(), stored, "{card:?}");
    }
}

#[test]
fn absent_cost_binds_null_and_numbers_bind_through_string() {
    let mut data = created();
    data.as_object_mut()
        .unwrap()
        .remove("acquisitionCostCurrencyCode");
    data["acquisitionCostAmount"] = json!(12.5);
    data["totalQuantity"] = json!("4");
    let v = values(CREATED, data);
    assert_eq!(v[7].as_deref(), Some("4"));
    assert_eq!(v[9].as_deref(), Some("12.5"));
    assert_eq!(v[10], None);
    let mut data = created();
    data["acquisitionCostAmount"] = json!(null);
    assert_eq!(values(CREATED, data)[9], None);
}

#[test]
fn an_adjustment_and_a_claim_bind_the_stream_version() {
    let planned = plan(ADJUSTED, json!({"itemId": "itm_1", "quantityDelta": -2}))
        .unwrap()
        .unwrap();
    assert_eq!(planned.sql, ADJUST);
    assert_eq!(planned.retry, None);
    assert_eq!(
        planned.values,
        some(&[Some("itm_1"), Some("-2"), Some(AT), Some("3")])
    );
    let planned = plan(CLAIMED, json!({"itemId": "itm_1"})).unwrap().unwrap();
    assert_eq!(planned.sql, CLAIM);
    assert_eq!(planned.retry, None);
    assert_eq!(planned.values, some(&[Some("itm_1"), Some("3"), Some(AT)]));
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    let mut data = created();
    data["itemId"] = json!(["itm_1"]);
    assert_eq!(plan(CREATED, data), Err(Refusal::ArrayBind("itemId")));
    let mut data = created();
    data["acquisitionCostAmount"] = json!({"amount": "1.00"});
    assert_eq!(
        plan(CREATED, data),
        Err(Refusal::ObjectBind("acquisitionCostAmount"))
    );
    assert_eq!(
        plan(ADJUSTED, json!({"itemId": "itm_1", "quantityDelta": [1]})),
        Err(Refusal::ArrayBind("quantityDelta"))
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(kind, json!([])), Err(Refusal::Data));
    }
    assert_eq!(plan("inventory.item.archived", json!([])), Ok(None));
}
