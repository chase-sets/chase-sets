use super::*;

const NOW: &str = "2026-12-02T10:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "any".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-02T10:00:01.000Z".into(),
        occurred_at: NOW.into(),
        trace_id: None,
    }
}

fn estimated(catalog_item: Value, product: Value) -> Fact {
    fact(
        ESTIMATED,
        json!({ "catalogItemId": catalog_item, "productId": product, "amount": "1.00" }),
    )
}

#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    assert!(REPLAY.valid());
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(found.len(), 1);
    let s = found[0];
    assert_eq!(s["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(s["handlerKind"], json!("reaction"));
    assert_eq!(s["sourceContextName"], json!(REPLAY.source));
    assert_eq!(s["targetContextName"], json!(REPLAY.target));
    assert_eq!(s["subscriptionVersion"], json!(REPLAY.version));
    assert_eq!(s["checkpointKey"], json!(CHECKPOINT));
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
    assert_eq!(
        CHECKPOINT,
        format!("{PROJECTION}:{}:v{}", REPLAY.source, REPLAY.version)
    );
    assert_eq!(
        LEASE,
        format!("projection-group:{}.{PROJECTION}", REPLAY.target)
    );
}

#[test]
fn an_estimate_requests_work_on_its_exact_product() {
    let row = estimated(json!("cat_1"), json!("cat_1::finish:foil"));
    let request = request(&row).unwrap().unwrap();
    let work = "9016017b1c9c48c58573a2cc5421fcdf3f08f04c1d99ad4124972874e56fd938";
    assert_eq!(request.stream(), format!("marketplace.offer-work-{work}"));
    assert_eq!(
        request.payload(NOW),
        json!({
            "catalogItemId": "cat_1",
            "productId": "cat_1::finish:foil",
            "kind": "reaction",
            "workId": work,
            "afterOfferId": "",
            "status": "pending",
            "availableAt": NOW,
        })
    );
}

/// Hashes `JSON.stringify` wrote in Node.
#[test]
fn work_is_named_from_the_text_json_stringify_writes() {
    let row = estimated(json!("cat \"\u{e9}\"\n\u{7f}\u{2028}"), json!("p\\"));
    let work = "3f21e1787f971b8aee7f77e323f8f6c816554d0e97db8f6b31850a2362fc4d9c";
    assert_eq!(request(&row).unwrap().unwrap().work, work);
}

#[test]
fn each_fact_names_its_own_work_and_names_it_again() {
    let row = estimated(json!("cat_1"), json!("p"));
    let work = |row: &Fact| request(row).unwrap().unwrap().work;
    assert_eq!(work(&row), work(&row));
    let later = Fact {
        id: "evt_2".into(),
        ..estimated(json!("cat_1"), json!("p"))
    };
    assert_ne!(work(&row), work(&later));
    assert_ne!(work(&row), work(&estimated(json!("cat_1"), json!("q"))));
}

#[test]
fn an_estimate_without_an_exact_product_is_poison() {
    for (catalog_item, product) in [
        (Value::Null, json!("p")),
        (json!("cat_1"), Value::Null),
        (json!(4), json!("p")),
        (json!("cat_1"), json!(["p"])),
    ] {
        assert_eq!(
            request(&estimated(catalog_item, product)),
            Err(Stop::Poison)
        );
    }
    assert_eq!(request(&fact(ESTIMATED, json!({}))), Err(Stop::Poison));
    // Empty text is text, as `typeof` reads it.
    assert!(request(&estimated(json!(""), json!(""))).unwrap().is_some());
}

#[test]
fn another_type_asks_for_nothing_and_a_payload_that_is_no_object_stalls() {
    assert_eq!(
        request(&fact("pricing.market-price.withdrawn", json!(null))),
        Ok(None)
    );
    for payload in [json!(null), json!([]), json!("text")] {
        assert_eq!(request(&fact(ESTIMATED, payload)), Err(Stop::Data));
    }
}

/// The worker's host keeps an object's members as written, and so do these tests.
#[test]
fn work_does_not_depend_on_the_order_its_members_are_written_in() {
    let asked = json!([{ "productId": "cat_1::finish:foil", "catalogItemId": "cat_1" }, "evt_1"]);
    assert!(asked.to_string().starts_with(r#"[{"productId""#));
    assert_eq!(
        super::work(&asked),
        "9016017b1c9c48c58573a2cc5421fcdf3f08f04c1d99ad4124972874e56fd938"
    );
}
