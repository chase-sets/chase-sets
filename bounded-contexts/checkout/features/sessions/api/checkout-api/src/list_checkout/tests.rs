use super::*;

fn prepared() -> Value {
    json!({
        "confirmationId": "chk_1",
        "sellListVersion": 3,
        "requestHash": hash(&json!(1)),
        "decisionsHash": hash(&json!(2)),
        "entry": { "snapshotId": "slrp_1" },
        "reviewPlan": { "version": 1, "lines": [] },
        "review": { "offerReviews": [], "productOfferReviews": [], "inventoryItems": [] },
        "estimate": { "status": "complete" },
        "readiness": { "status": "ready", "sellerReadiness": { "status": "ready" } },
    })
}

#[test]
fn a_preparation_is_read_only_while_it_is_whole() {
    assert!(is_preparation(&prepared(), "chk_1"));
    assert!(!is_preparation(&prepared(), "chk_2"));
    for (path, value) in [
        ("/sellListVersion", json!(0)),
        ("/sellListVersion", json!("3")),
        ("/requestHash", json!("one")),
        ("/decisionsHash", json!(null)),
        ("/entry/snapshotId", json!("")),
        ("/reviewPlan/version", json!(2)),
        ("/reviewPlan/lines", json!({})),
        ("/review/productOfferReviews", json!(null)),
        ("/estimate/status", json!("unavailable")),
        ("/readiness/status", json!("needs-resolution")),
        ("/readiness/sellerReadiness/status", json!("blocked")),
    ] {
        let mut kept = prepared();
        *kept.pointer_mut(path).expect("a field") = value;
        assert!(!is_preparation(&kept, "chk_1"), "{path}");
    }
}

#[test]
fn a_confirmation_has_a_short_name() {
    for id in ["a", "chk_1-A", &"x".repeat(128)] {
        assert!(is_id(id), "{id}");
    }
    for id in ["", "a b", "a.b", "\u{e9}", &"x".repeat(129)] {
        assert!(!is_id(id), "{id}");
    }
}

#[test]
fn a_request_is_known_by_what_it_said() {
    let hash = |body: Value| Asked::told(&body).expect("a request").hash();
    let nothing = hash(json!({}));
    // An empty text says nothing, and the name of a confirmation is no part of it.
    let empty = json!({ "entryReadinessSnapshotId": "", "confirmationId": "chk_1", "other": 1 });
    assert_eq!(hash(empty), nothing);
    for said in [
        json!({ "entryReadinessSnapshotId": "slrp_1" }),
        json!({ "entryReadinessSourceRevision": "slr_1" }),
        json!({ "label": { "preference": "prepaid-label" } }),
        json!({ "lineActions": [{ "lineId": "sll_1", "action": "smart-match" }] }),
    ] {
        assert_ne!(hash(said.clone()), nothing, "{said}");
    }
    let expected = crate::cart_attempt::hash(&json!({
        "decisions": { "lineOutcomes": [], "lineActions": [] },
    }));
    assert_eq!(nothing, expected);
}

#[test]
fn only_a_confirmation_that_changed_is_a_conflict() {
    let status = |stop| match stop {
        Stop::Told(answer) => answer.status,
        Stop::Failed(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    assert_eq!(status(changed()), StatusCode::CONFLICT);
    assert_eq!(status(stale()), StatusCode::BAD_REQUEST);
    assert_eq!(status(refused(INVALID, UNNAMED)), StatusCode::BAD_REQUEST);
}

#[test]
fn a_line_for_an_offer_is_compared_with_the_quantity_it_was_stored_with() {
    let row = |kind: &str| {
        let row = json!({ "line_id": "sll_1", "line_type": kind, "quantity": 5 });
        row.as_object().expect("a row").clone()
    };
    let two = json!(2);
    let stored = HashMap::from([("sll_1", &two)]);
    assert_eq!(owned(&row(SELECTED), &stored)["quantity"], 2);
    assert_eq!(owned(&row(SELECTED), &HashMap::new())["quantity"], 5);
    assert_eq!(owned(&row("product"), &stored)["quantity"], 5);
}

#[test]
fn only_the_stock_that_a_plan_lists_is_kept() {
    let item = |id: &str| {
        let item = json!({ "item_id": id });
        item.as_object().expect("a row").clone()
    };
    let review = Reviewed {
        offers: Vec::new(),
        products: Vec::new(),
        stock: vec![item("inv_1"), item("inv_2")],
    };
    let plan = json!({ "lines": [
        { "fallbackListing": null },
        { "fallbackListing": { "inventoryItemId": "inv_2" } },
    ] });
    let kept = chosen(review, &plan).stock;
    assert_eq!(kept, [item("inv_2")]);
}
