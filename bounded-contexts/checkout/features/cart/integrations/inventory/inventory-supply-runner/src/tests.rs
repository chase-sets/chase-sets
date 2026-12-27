use super::*;
use serde_json::json;

fn some(values: &[&str]) -> Vec<Option<String>> {
    values.iter().map(|v| Some((*v).to_owned())).collect()
}

const AT: &str = "2026-12-01T00:00:00.000Z";

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:checkout.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Checkout's worker graph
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
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    for unset in [
        "projectionCascadeChunkSize",
        "projectionTransactionTimeoutMs",
        "projectionStatementTimeoutMs",
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handled: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
    handled.sort();
    let mut types = EVENT_TYPES.to_vec();
    types.sort();
    assert_eq!(handled, types);
}

/// The incumbent group is replay-only over its three tables.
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
}

/// Every statement is the incumbent's text, so an edit there fails here.
#[test]
fn every_statement_is_the_incumbent_text() {
    let source = include_str!("../../inventory-projection.ts");
    for sql in [
        LOCATION_CREATED,
        LOCATION_UPDATED,
        LOCATION_ARCHIVED,
        ITEM_CREATED,
        ITEM_ADJUSTED,
        HOLD_PLACED,
        HOLD_TOUCHED,
        HOLD_TERMINAL,
        RECOMPUTE,
    ] {
        assert!(source.contains(&format!("`{sql}`")), "{sql}");
    }
    assert_eq!(source.matches(&format!("`{HOLD_TOUCHED}`")).count(), 2);
}

#[test]
fn a_location_binds_its_address_through_json_stringify() {
    let data = json!({"storageLocationId": "loc_1", "accountId": "acc_1", "name": 7, "shipFromCode": true,
        "shipFromAddress": {"line1": "1 Main", "zip": 1.0}});
    let planned = plan("inventory.storage-location.created", &data, 3, AT)
        .unwrap()
        .unwrap();
    assert_eq!(planned.first.sql, LOCATION_CREATED);
    assert_eq!(
        planned.first.values,
        some(&[
            "loc_1",
            "acc_1",
            "7",
            "true",
            r#"{"line1":"1 Main","zip":1}"#,
            AT
        ])
    );
    assert_eq!(planned.then, Then::Nothing);
    // An absent or null address is {}; a string is its JSON text.
    for (address, text) in [
        (None, "{}"),
        (Some(json!(null)), "{}"),
        (Some(json!("x")), "\"x\""),
    ] {
        let mut data = json!({"storageLocationId": "loc_1", "name": "n", "shipFromCode": "c"});
        if let Some(address) = address {
            data["shipFromAddress"] = address;
        }
        let planned = plan("inventory.storage-location.updated", &data, 4, AT)
            .unwrap()
            .unwrap();
        assert_eq!(planned.first.sql, LOCATION_UPDATED);
        assert_eq!(planned.first.values[3].as_deref(), Some(text));
    }
    let archived = plan("inventory.storage-location.archived", &json!({}), 5, AT)
        .unwrap()
        .unwrap();
    assert_eq!(archived.first.values, vec![None, Some(AT.to_owned())]);
}

#[test]
fn a_created_item_binds_its_options_and_graded_card_then_recomputes() {
    let data = json!({"itemId": "itm_1", "catalogItemId": "cat_1", "productId": "prd_1",
        "selectedOptions": [{"dimensionId": "condition", "optionId": "nm"}],
        "gradedCard": {"grade": 9.5}, "storageLocationId": "loc_1", "totalQuantity": 3});
    let planned = plan("inventory.item.created", &data, 2, AT)
        .unwrap()
        .unwrap();
    assert_eq!(planned.first.sql, ITEM_CREATED);
    assert_eq!(
        planned.first.values,
        vec![
            Some("itm_1".into()),
            None,
            Some("cat_1".into()),
            Some("prd_1".into()),
            Some(r#"[{"dimensionId":"condition","optionId":"nm"}]"#.into()),
            Some(r#"{"grade":9.5}"#.into()),
            Some("loc_1".into()),
            Some("3".into()),
            Some("2".into()),
            Some(AT.into()),
        ]
    );
    assert_eq!(planned.then, Then::Recompute(Some("itm_1".into())));
    // Options that are not an array bind []; a graded card that is not an
    // object binds NULL, while an array (an object to typeof) is stringified.
    for (options, card, want_options, want_card) in [
        (json!({"a": 1}), json!("graded"), "[]", None),
        (json!(null), json!([1, 2]), "[]", Some("[1,2]")),
        (json!("x"), json!(7), "[]", None),
    ] {
        let data = json!({"itemId": 5, "selectedOptions": options, "gradedCard": card, "totalQuantity": 1.5});
        let planned = plan("inventory.item.created", &data, 1, AT)
            .unwrap()
            .unwrap();
        assert_eq!(planned.first.values[0].as_deref(), Some("5"));
        assert_eq!(planned.first.values[4].as_deref(), Some(want_options));
        assert_eq!(planned.first.values[5].as_deref(), want_card);
        assert_eq!(planned.first.values[7].as_deref(), Some("1.5"));
        assert_eq!(planned.then, Then::Recompute(Some("5".into())));
    }
}

#[test]
fn adjustments_and_holds_bind_the_stream_version_and_recompute_their_item() {
    let adjusted = plan(
        "inventory.item.adjusted",
        &json!({"itemId": "itm_1", "quantityDelta": -2}),
        6,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(adjusted.first.sql, ITEM_ADJUSTED);
    assert_eq!(adjusted.first.values, some(&["itm_1", "-2", AT, "6"]));
    assert_eq!(adjusted.then, Then::Recompute(Some("itm_1".into())));
    let placed = plan(
        "inventory.hold.placed",
        &json!({"holdId": "hld_1", "itemId": "itm_1", "quantity": 1}),
        1,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(placed.first.sql, HOLD_PLACED);
    assert_eq!(placed.first.values, some(&["hld_1", "itm_1", "1", "1", AT]));
    assert_eq!(placed.then, Then::Recompute(Some("itm_1".into())));
    // An absent item binds NULL to both statements.
    let absent = plan("inventory.item.adjusted", &json!({}), 2, AT)
        .unwrap()
        .unwrap();
    assert_eq!(absent.then, Then::Recompute(None));
    for kind in ["inventory.hold.converted", "inventory.hold.extended"] {
        let touched = plan(kind, &json!({"holdId": "hld_1"}), 2, AT)
            .unwrap()
            .unwrap();
        assert_eq!(touched.first.sql, HOLD_TOUCHED);
        assert_eq!(touched.first.values, some(&["hld_1", AT, "2"]));
        assert_eq!(touched.then, Then::Nothing);
    }
}

#[test]
fn a_terminal_hold_recomputes_the_returned_item() {
    let released = plan(
        "inventory.hold.released",
        &json!({"holdId": "hld_1", "releasedAt": "2026-12-02T00:00:00Z", "expiredAt": "x"}),
        3,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(released.first.sql, HOLD_TERMINAL);
    assert_eq!(
        released.first.values,
        some(&["hld_1", "released", "2026-12-02T00:00:00Z", AT, "3"])
    );
    assert_eq!(released.then, Then::RecomputeReturned);
    let expired = plan(
        "inventory.hold.expired",
        &json!({"holdId": "hld_1", "releasedAt": "x", "expiredAt": "2026-12-03T00:00:00Z"}),
        4,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        expired.first.values,
        some(&["hld_1", "expired", "2026-12-03T00:00:00Z", AT, "4"])
    );
    let consumed = plan(
        "inventory.hold.consumed",
        &json!({"holdId": "hld_1", "releasedAt": "x", "consumedAt": "2026-12-04T00:00:00Z"}),
        5,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(consumed.first.sql, HOLD_TERMINAL);
    assert_eq!(
        consumed.first.values,
        some(&["hld_1", "consumed", "2026-12-04T00:00:00Z", AT, "5"])
    );
    assert_eq!(consumed.then, Then::RecomputeReturned);
    assert_eq!(recompute(Some("itm_1".into())).values, some(&["itm_1"]));
    assert_eq!(recompute(None).sql, RECOMPUTE);
}

#[test]
fn other_types_are_skipped_and_unbuildable_payloads_refused() {
    assert_eq!(plan("inventory.item.archived", &json!([]), 1, AT), Ok(None));
    assert_eq!(
        plan("inventory.item.created", &json!([]), 1, AT),
        Err(Refusal::Data)
    );
    assert_eq!(
        plan("inventory.hold.placed", &json!("x"), 1, AT),
        Err(Refusal::Data)
    );
    assert_eq!(
        plan(
            "inventory.item.created",
            &json!({"itemId": ["itm_1"]}),
            1,
            AT
        ),
        Err(Refusal::ArrayBind("itemId"))
    );
    assert_eq!(
        plan(
            "inventory.hold.released",
            &json!({"holdId": "h", "releasedAt": []}),
            1,
            AT
        ),
        Err(Refusal::ArrayBind("releasedAt"))
    );
}

/// An object bound directly into a text column would take this port's
/// lexical key order rather than the incumbent's jsonb order, so it stalls.
#[test]
fn a_directly_bound_object_is_refused() {
    assert_eq!(
        plan(
            "inventory.storage-location.created",
            &json!({"storageLocationId": {"bb": 1, "a": 2}}),
            1,
            AT
        ),
        Err(Refusal::ObjectBind("storageLocationId"))
    );
    assert_eq!(
        plan(
            "inventory.hold.placed",
            &json!({"holdId": "h", "itemId": {"x": 1}}),
            1,
            AT
        ),
        Err(Refusal::ObjectBind("itemId"))
    );
    // The handler's own JSON conversions still take objects, into jsonb.
    assert!(
        plan(
            "inventory.storage-location.updated",
            &json!({"storageLocationId": "l", "shipFromAddress": {"bb": 1, "a": 2}}),
            1,
            AT
        )
        .is_ok()
    );
}

#[test]
fn numbers_take_javascript_string_forms() {
    assert_eq!(
        stringify(&json!({"a": 1e21, "b": 0.1, "c": -0.0, "d": 5e-324, "e": "q\"\n"})),
        r#"{"a":1e+21,"b":0.1,"c":0,"d":5e-324,"e":"q\"\n"}"#
    );
    let planned = plan(
        "inventory.item.adjusted",
        &json!({"itemId": "i", "quantityDelta": 1e21}),
        1,
        AT,
    )
    .unwrap()
    .unwrap();
    assert_eq!(planned.first.values[1].as_deref(), Some("1e+21"));
}
