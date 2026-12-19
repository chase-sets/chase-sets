use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn values(kind: &str, data: Value) -> Vec<Option<String>> {
    plan(kind, &data, AT).unwrap().unwrap().values
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        "inventory-storage-location-projection:inventory:v1"
    );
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

/// The incumbent group declares a truncating reset over its own table; its
/// linked reset replaces the truncate, as this runner's reset does.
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
}

#[test]
fn a_created_fact_binds_every_member_and_the_recorded_time() {
    let planned = plan(
        CREATED,
        &json!({
            "storageLocationId": "loc_1",
            "accountId": "acc_1",
            "name": "Shelf",
            "description": null,
            "shipFromCode": "US-TX",
            "shipFromAddress": {"line1": "1 Main", "nested": [true, null], "zip": 75001.0},
        }),
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, UPSERT);
    assert_eq!(
        planned.values,
        vec![
            Some("loc_1".into()),
            Some("acc_1".into()),
            Some("Shelf".into()),
            None,
            Some("US-TX".into()),
            Some(r#"{"line1":"1 Main","nested":[true,null],"zip":75001}"#.into()),
            Some(AT.into()),
        ]
    );
}

#[test]
fn an_updated_fact_binds_without_the_account() {
    assert_eq!(
        values(
            UPDATED,
            json!({"storageLocationId": "loc_1", "accountId": "ignored", "name": "Bin", "description": "d", "shipFromCode": "C", "shipFromAddress": {}})
        ),
        vec![
            Some("loc_1".into()),
            Some("Bin".into()),
            Some("d".into()),
            Some("C".into()),
            Some("{}".into()),
            Some(AT.into()),
        ]
    );
    assert_eq!(plan(UPDATED, &json!({}), AT).unwrap().unwrap().sql, UPDATE);
}

#[test]
fn an_archived_fact_binds_the_id_and_time() {
    let planned = plan(ARCHIVED, &json!({"storageLocationId": "loc_1"}), AT)
        .unwrap()
        .unwrap();
    assert_eq!(planned.sql, ARCHIVE);
    assert_eq!(planned.values, vec![Some("loc_1".into()), Some(AT.into())]);
}

/// The address goes through `JSON.stringify` before node-postgres sees it:
/// undefined stays NULL (which the NOT NULL column refuses on both sides),
/// null and arrays become JSON text, numbers take JavaScript's form.
#[test]
fn the_address_is_json_text_as_the_incumbent_stringifies_it() {
    let address = |value: Option<Value>| {
        let mut data = json!({"storageLocationId": "loc_1"});
        if let Some(value) = value {
            data["shipFromAddress"] = value;
        }
        values(UPDATED, data)[4].clone()
    };
    assert_eq!(address(None), None);
    assert_eq!(address(Some(Value::Null)), Some("null".into()));
    assert_eq!(
        address(Some(json!(["a", 1e21]))),
        Some(r#"["a",1e+21]"#.into())
    );
    assert_eq!(address(Some(json!("x"))), Some(r#""x""#.into()));
    assert_eq!(
        address(Some(serde_json::from_str("12345678901234567890").unwrap())),
        Some("12345678901234567000".into())
    );
}

/// Other members take node-postgres's `prepareValue`: numbers and booleans
/// through `String`, objects through `JSON.stringify`, arrays refused.
#[test]
fn members_bind_as_node_postgres_prepares_them() {
    let v = values(
        CREATED,
        json!({"storageLocationId": 7.0, "accountId": true, "name": {"en": "x"}, "shipFromCode": 0.1}),
    );
    assert_eq!(v[0].as_deref(), Some("7"));
    assert_eq!(v[1].as_deref(), Some("true"));
    assert_eq!(v[2].as_deref(), Some(r#"{"en":"x"}"#));
    assert_eq!(v[3], None);
    assert_eq!(v[4].as_deref(), Some("0.1"));
    assert_eq!(
        plan(CREATED, &json!({"name": ["a"]}), AT),
        Err(Refusal::ArrayBind("name"))
    );
    // An object whose text depends on member order stalls.
    for name in [
        json!({"en": "x", "fr": "y"}),
        json!({"en": {"a": 1, "b": 2}}),
        json!({"en": [{"a": 1, "b": 2}]}),
    ] {
        assert_eq!(
            plan(CREATED, &json!({"name": name}), AT),
            Err(Refusal::ObjectBind("name"))
        );
    }
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(ARCHIVED, &json!("text"), AT), Err(Refusal::Data));
    assert_eq!(plan(CREATED, &json!([]), AT), Err(Refusal::Data));
    assert_eq!(plan("inventory.item.created", &json!("text"), AT), Ok(None));
}

#[test]
fn a_stored_fact_plans_with_its_recorded_time() {
    let row = Fact {
        id: "evt_1".into(),
        stream: "inventory.storage-location-loc_1".into(),
        version: 2,
        position: 9,
        kind: ARCHIVED.into(),
        payload: json!({"storageLocationId": "loc_1"}),
        recorded_at: "2026-12-02T03:04:05.678Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    };
    assert_eq!(
        statement(&row).unwrap().unwrap().values,
        vec![
            Some("loc_1".into()),
            Some("2026-12-02T03:04:05.678Z".into())
        ]
    );
}
