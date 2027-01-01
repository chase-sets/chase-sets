use super::*;

fn history(events: &[(&str, Value)]) -> Vec<Stored> {
    let stored = |(at, (kind, payload)): (usize, &(&str, Value))| Stored {
        id: format!("evt_{at}"),
        version: at as i64 + 1,
        position: at as i64 + 1,
        kind: format!("checkout.session.{kind}"),
        payload: payload.clone(),
        metadata: json!({}),
        performed_by_user_id: String::new(),
        for_account_id: String::new(),
    };
    events.iter().enumerate().map(stored).collect()
}

fn started(more: Value) -> (&'static str, Value) {
    let mut data = json!({
        "sessionId": "chk_1", "buyerAccountId": "acc_1", "sourceType": "cart",
        "optimizationGoal": "fewest-shipments", "fulfillmentPreviewRevision": "rev_1",
        "fulfillmentPreviewSnapshot": { "revision": "rev_1" }, "cartReadinessSnapshot": null,
        "presentedAnonymousCartId": "anon_1", "splitGroupHandoff": null, "shippingOption": "standard",
        "lines": [{ "cartLineId": "cli_1", "quantity": 3 }, { "cartLineId": "cli_2", "quantity": 1 }],
        "createdAt": "T1",
    });
    let Value::Object(more) = more else {
        panic!("no object")
    };
    data.as_object_mut().unwrap().extend(more);
    ("started", data)
}

fn ordered(plan: Option<Value>) -> (&'static str, Value) {
    let mut data = json!({ "sessionId": "chk_1", "orderIds": ["ord_1"], "recordedAt": "T9" });
    if let Some(plan) = plan {
        data["orderCartCleanupPlan"] = plan;
    }
    ("orders-created", data)
}

fn plan() -> Value {
    json!({ "buyerAccountId": "acc_1", "sourceOwnerKeys": ["acc_1", "anon_1"], "lineIds": ["cli_2"] })
}

#[test]
fn a_session_is_told_under_the_names_of_its_page() {
    let held = json!([{ "holdId": "hld_1", "status": "active" }, { "holdId": "hld_2", "status": "active" }]);
    let address = json!({ "shippingAddressId": "adr_1", "city": "Bend" });
    let state = State::of(&history(&[
        started(json!({})),
        (
            "shipping-address-set",
            json!({ "shippingAddress": address, "selectedAt": "T2" }),
        ),
        (
            "reservations-recorded",
            json!({ "reservations": held, "recordedAt": "T3" }),
        ),
        (
            "cancelled",
            json!({ "cancelledAt": "T4", "releasedReservationIds": ["hld_2"] }),
        ),
    ]));
    let told = state.unwrap().row().unwrap();
    let names: Vec<&str> = told.keys().map(String::as_str).collect();
    assert_eq!(names, ROW.map(|(column, _)| column));
    assert_eq!(told["shipping_address_id"], "adr_1");
    assert_eq!(told["fulfillment_preview_revision"], Value::Null);
    assert_eq!(told["cancelled_at"], "T4");
    assert_eq!(told["updated_at"], "T4");
    let held = told["checkout_reservations"].as_array().unwrap();
    let held: Vec<_> = held.iter().map(|one| one["status"].as_str()).collect();
    assert_eq!(held, [Some("active"), Some("released")]);
}

#[test]
fn the_last_quote_outlives_what_the_buyer_changes() {
    let quoted = |revision: &str, quote: Value| {
        let quote = json!({
            "fulfillmentPreviewRevision": revision, "fulfillmentPreviewSnapshot": quote, "recordedAt": "T2",
        });
        ("fulfillment-preview-recorded", quote)
    };
    let state = State::of(&history(&[
        started(json!({})),
        quoted("rev_2", json!({ "revision": "rev_2" })),
        quoted("rev_3", Value::Null),
        (
            "shipping-option-selected",
            json!({ "shippingOption": "priority", "selectedAt": "T3" }),
        ),
        (
            "orders-created",
            json!({
                "orderIds": ["ord_1"], "fulfillmentPreviewRevision": "rev_2",
                "acknowledgedMaterialChanges": true, "recordedAt": "T4",
            }),
        ),
    ]))
    .unwrap();
    assert_eq!(state.quote(), json!({ "revision": "rev_2" }));
    assert_eq!(state.acknowledged(), json!(true));
    let told = state.row().unwrap();
    assert_eq!(told["fulfillment_preview_revision"], "rev_2");
    assert_eq!(told["fulfillment_preview_snapshot"], Value::Null);
    assert_eq!(told["order_write_commit_positions"], json!([]));
}

#[test]
fn what_is_left_to_take_out_of_the_carts_has_to_fit_the_session() {
    let done = json!({ "sessionId": "chk_1", "completedAt": "T9" });
    let done = ("cart-cleanup-completed", done);
    let refused = |events: &[(&str, Value)]| State::of(&history(events)).err();
    for (name, more, plan, fits) in [
        ("nothing", json!({}), None, true),
        ("a plan", json!({}), Some(plan()), true),
        (
            "a cart nobody presented",
            json!({ "presentedAnonymousCartId": null }),
            Some(plan()),
            false,
        ),
        (
            "no cart",
            json!({ "sourceType": "buy-now" }),
            Some(plan()),
            false,
        ),
        ("null", json!({}), Some(Value::Null), false),
    ] {
        let told = refused(&[started(more), ordered(plan)]);
        assert_eq!(told, (!fits).then(|| invalid(INVALID_PLAN)), "{name}");
    }
    for (name, change) in [
        ("buyerAccountId", json!("acc_2")),
        ("sourceOwnerKeys", json!(["anon_1", "acc_1"])),
        ("lineIds", json!(["cli_3"])),
        ("lineIds", json!(["cli_1", "cli_1"])),
        ("lineIds", json!([1])),
    ] {
        let mut plan = plan();
        plan[name] = change;
        let told = refused(&[started(json!({})), ordered(Some(plan))]);
        assert_eq!(told, Some(invalid(INVALID_PLAN)), "{name}");
    }
    let begun = started(json!({}));
    let told = refused(&[begun.clone(), ordered(Some(plan())), done.clone()]);
    assert_eq!(told, None);
    let told = refused(&[begun, ordered(None), done]);
    assert_eq!(told, Some(invalid(INVALID_COMPLETION)));
}

#[test]
fn a_line_can_be_ordered_in_part() {
    let told = |partly: Value| {
        let mut plan = plan();
        plan["partlyOrderedLines"] = partly;
        State::of(&history(&[started(json!({})), ordered(Some(plan))]))
    };
    let of = |line: &str, quantity: Value| json!({ "lineId": line, "quantity": quantity });
    for fits in [
        json!([]),
        json!([of("cli_1", json!(1))]),
        json!([of("cli_1", json!(2))]),
    ] {
        assert!(told(fits.clone()).is_ok(), "{fits}");
    }
    for not in [
        Value::Null,
        json!({}),
        json!([null]),
        json!([of("cli_1", json!(3))]),
        json!([of("cli_1", json!(0))]),
        json!([of("cli_1", json!(1.5))]),
        json!([of("cli_1", json!("1"))]),
        json!([of("cli_3", json!(1))]),
        json!([of("cli_2", json!(1))]),
        json!([of("cli_1", json!(1)), of("cli_1", json!(1))]),
    ] {
        assert_eq!(
            told(not.clone()).err(),
            Some(invalid(INVALID_PLAN)),
            "{not}"
        );
    }
    // Also in the lines that were ordered whole.
    let twice = json!({
        "buyerAccountId": "acc_1", "sourceOwnerKeys": ["acc_1", "anon_1"], "lineIds": ["cli_1"],
        "partlyOrderedLines": [of("cli_1", json!(1))],
    });
    let told = State::of(&history(&[started(json!({})), ordered(Some(twice))]));
    assert_eq!(told.err(), Some(invalid(INVALID_PLAN)));
}

#[test]
fn a_session_names_the_lines_that_stayed_in_the_cart() {
    let told = |plan: Option<Value>| {
        let state = State::of(&history(&[started(json!({})), ordered(plan)])).unwrap();
        let row = state.row().unwrap();
        let last = row.keys().next_back().unwrap().clone();
        (last, row.get("cart_line_ids_left_out").cloned())
    };
    let of = |lines: Value| {
        let mut plan = plan();
        plan["lineIds"] = lines;
        Some(plan)
    };
    let name = "cart_line_ids_left_out".to_owned();
    assert_eq!(
        told(of(json!(["cli_2"]))),
        (name.clone(), Some(json!(["cli_1"])))
    );
    assert_eq!(told(of(json!([]))), (name, Some(json!(["cli_1", "cli_2"]))));
    for plan in [of(json!(["cli_2", "cli_1"])), None] {
        assert_eq!(told(plan), ("handoff_expires_at".to_owned(), None));
    }
}

#[test]
fn a_history_nobody_can_read_is_no_session() {
    for (events, stop) in [
        (vec![("renamed", json!({}))], unread()),
        (vec![started(json!({ "lines": null }))], unread()),
        (
            vec![started(json!({ "createdAt": "" }))],
            invalid(NOT_FOUND),
        ),
        (vec![], invalid(NOT_FOUND)),
    ] {
        let told = State::of(&history(&events)).and_then(|state| state.row());
        assert_eq!(told, Err(stop));
    }
}
