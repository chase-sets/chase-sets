use super::*;
use chase_sets_event_store::Stored;

const ASKED: Asked<'static> = Asked {
    order: "ord_1",
    buyer: "acc_buyer",
    tenant: "tnt_1",
};
const SINCE: &str = "2026-08-01T00:00:00.000Z";

/// A history whose events are stored a second apart.
fn history(events: &[(&str, Value)]) -> Vec<Recorded> {
    let stored = events.iter().zip(1..).map(|((kind, payload), version)| {
        let at = format!("2026-08-02T00:00:{version:02}.000Z");
        Recorded {
            event: Stored {
                id: format!("evt_{version}"),
                version,
                position: version,
                kind: (*kind).to_owned(),
                payload: payload.clone(),
                metadata: json!({}),
                performed_by_user_id: "usr_1".to_owned(),
                for_account_id: "acc_buyer".to_owned(),
            },
            tenant_id: "tnt_1".to_owned(),
            occurred_at: at.clone(),
            recorded_at: at,
        }
    });
    stored.collect()
}

fn request() -> Value {
    json!({
        "reservationRequestId": "rsv_1", "inventoryItemId": "inv_1", "sellerAccountId": "acc_seller", "quantity": 2,
    })
}

/// The same with more fields, or others.
fn with(of: Value, more: Value) -> Value {
    let (Value::Object(mut all), Value::Object(more)) = (of, more) else {
        unreachable!()
    };
    all.extend(more);
    Value::Object(all)
}

fn made() -> (&'static str, Value) {
    let made = json!({
        "orderId": "ord_1", "buyerAccountId": "acc_buyer", "sourceType": "buy-now",
        "lines": [{ "lineId": "oln_1", "lineTotalAmount": "20.00" }], "reservationRequests": [request()],
    });
    ("ordering.order.created", made)
}

fn confirmed() -> (&'static str, Value) {
    let more = json!({ "orderId": "ord_1", "holdId": "hld_1" });
    (
        "ordering.order.reservation-confirmed",
        with(request(), more),
    )
}

fn cancelled(status: &str, hold: Value, why: &str) -> (&'static str, Value) {
    let more =
        json!({ "holdId": hold, "status": status, "rejectionReason": null, "releasedAt": null });
    let requests = [with(request(), more)];
    let data = json!({ "orderId": "ord_1", "reason": why, "reservationRequests": requests });
    ("ordering.order.cancelled", data)
}

fn of_order(kind: &'static str) -> (&'static str, Value) {
    (kind, json!({ "orderId": "ord_1" }))
}

fn told(events: &[(&str, Value)]) -> Result<Order, Untold> {
    Order::fold(&history(events), &ASKED, SINCE)
}

/// What is told of an order whose only stock is in this state.
fn state_of(order: &Order, status: Status) -> &'static str {
    state(order, &[Hold { status, version: 1 }]).unwrap()
}

#[test]
fn a_time_is_one_in_utc_that_there_is() {
    let of = |at: &str| window(&json!({ "windowOpenedAt": at }));
    for (at, read) in [
        ("2026-08-01T00:00:00Z", "2026-08-01T00:00:00.000Z"),
        ("2026-08-01T23:59:59.5Z", "2026-08-01T23:59:59.500Z"),
        ("2024-02-29T00:00:00.123456789Z", "2024-02-29T00:00:00.123Z"),
    ] {
        assert_eq!(of(at).as_deref(), Some(read), "{at}");
    }
    for at in [
        "",
        "2026-08-01",
        "2026-08-01T00:00Z",
        "2026-08-01T00:00:00",
        "2026-08-01T00:00:00+00:00",
        "2026-08-01t00:00:00z",
        "2026-08-01T00:00:00.Z",
        "2026-08-01T00:00:00.1234567890Z",
        "2026-08-01T00:00:00,5Z",
        "2026-08-01T24:00:00Z",
        "2026-08-01T00:60:00Z",
        "2026-08-01T00:00:60Z",
        "2026-02-29T00:00:00Z",
        "2026-13-01T00:00:00Z",
        "2026-00-01T00:00:00Z",
        "2026-01-00T00:00:00Z",
        " 2026-08-01T00:00:00Z",
        "2026-08-01T00:00:00Z\n",
        "2026-08-0\u{661}T00:00:00Z",
    ] {
        assert_eq!(of(at), None, "{at}");
    }
    for body in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "windowOpenedAt": 7 }),
        json!({ "windowOpenedAt": SINCE, "orderId": "ord_1" }),
    ] {
        assert_eq!(window(&body), None, "{body}");
    }
}

#[test]
fn an_order_is_told_by_its_whole_history() {
    let pending = || of_order("ordering.order.pending-payment-recorded");
    let ready = || of_order("ordering.order.ready-for-fulfillment-recorded");
    let after = |order: &Order, state: &str, status: &str| {
        let told = report(order, &[]).unwrap();
        assert_eq!(
            (&told["state"], &told["orderStatus"]),
            (&json!(state), &json!(status))
        );
    };
    let order = told(&[made()]).unwrap();
    after(&order, "live-cancelable", "pending-reservation");
    let order = told(&[made(), confirmed(), pending()]).unwrap();
    after(&order, "live-cancelable", "pending-payment");
    let order = told(&[made(), confirmed(), pending(), ready()]).unwrap();
    after(&order, "captured-remedy-required", "ready-for-fulfillment");
    // Money was taken, so giving back the stock is not all there is to do.
    let over = cancelled("confirmed", json!("hld_1"), "seller-cancelled");
    let order = told(&[made(), confirmed(), pending(), ready(), over]).unwrap();
    after(&order, "captured-remedy-required", "cancelled");
    assert_eq!(order.releases_for(), None);
}

#[test]
fn an_order_of_another_is_as_one_that_is_not_there() {
    let refused = |asked: &Asked<'_>| Order::fold(&history(&[made()]), asked, SINCE).unwrap_err();
    let other = |buyer, tenant| Asked {
        buyer,
        tenant,
        ..ASKED
    };
    assert_eq!(refused(&other("acc_other", "tnt_1")), Untold::NotFound);
    assert_eq!(refused(&other("acc_buyer", "tnt_2")), Untold::NotFound);
    assert_eq!(told(&[]).unwrap_err(), Untold::NotFound);
}

#[test]
fn a_history_that_is_not_as_it_must_be_tells_nothing() {
    let none = || cancelled("pending", Value::Null, "buyer-cancelled");
    let changed = |more: Value| (made().0, with(made().1, more));
    let twice = [request(), request()];
    for (name, events) in [
        ("no beginning", vec![confirmed()]),
        ("two beginnings", vec![made(), made()]),
        ("no source", vec![changed(json!({ "sourceType": " " }))]),
        ("no lines", vec![changed(json!({ "lines": [] }))]),
        (
            "no requests",
            vec![changed(json!({ "reservationRequests": [] }))],
        ),
        (
            "a request twice",
            vec![changed(json!({ "reservationRequests": twice }))],
        ),
        ("a hold told twice", vec![made(), confirmed(), confirmed()]),
        (
            "paid before stock",
            vec![made(), of_order("ordering.order.pending-payment-recorded")],
        ),
        ("stock after its end", vec![made(), none(), confirmed()]),
        ("two ends", vec![made(), none(), none()]),
        (
            "an end that says otherwise",
            vec![made(), confirmed(), none()],
        ),
        (
            "what nobody writes",
            vec![made(), of_order("ordering.order.noted")],
        ),
    ] {
        assert_eq!(told(&events).unwrap_err(), Untold::Incomplete, "{name}");
    }
    let early = Order::fold(&history(&[made()]), &ASKED, "2026-08-02T00:00:01.001Z");
    assert_eq!(early.unwrap_err(), Untold::Incomplete);
}

#[test]
fn stock_counts_as_given_back_only_for_the_cancellation_and_after_it() {
    let released = |why: &str, at: &str| Status::Released {
        why: why.to_owned(),
        at: at.to_owned(),
    };
    let (after, before) = ("2026-08-02T00:00:03.000Z", "2026-08-02T00:00:02.999Z");
    for (why, reason, other) in [
        ("payment-deadline", "payment-deadline", "order-cancelled"),
        ("buyer-cancelled", "order-cancelled", "payment-deadline"),
    ] {
        let over = cancelled("confirmed", json!("hld_1"), why);
        let order = told(&[made(), confirmed(), over]).unwrap();
        assert_eq!(
            state_of(&order, Status::Active),
            "cancelled-release-pending"
        );
        assert_eq!(
            state_of(&order, released(reason, after)),
            "cleanup-complete"
        );
        for status in [
            released(other, after),
            released(reason, before),
            Status::Consumed,
            Status::Expired,
        ] {
            assert_eq!(state_of(&order, status), "cancelled-cleanup-blocked");
        }
    }
}

fn placed(purpose: &str) -> (&'static str, Value) {
    let source = json!({ "orderId": "ord_1", "reservationRequestId": "rsv_1" });
    let data = json!({
        "holdId": "hld_1", "accountId": "acc_seller", "itemId": "inv_1", "quantity": 2, "purpose": purpose,
        "sourceRef": if purpose == "order" { source } else { json!({ "checkoutSessionId": "chk_1" }) },
    });
    ("inventory.hold.placed", data)
}

fn of_hold(kind: &'static str, more: Value) -> (&'static str, Value) {
    (kind, with(json!({ "holdId": "hld_1" }), more))
}

#[test]
fn a_hold_is_the_orders_from_its_start_or_from_when_a_checkout_became_one() {
    let order = told(&[made()]).unwrap();
    let fold = |events: &[_]| stock::folded(&history(events), "ord_1", &order.declared[0], "hld_1");
    let extended = |count: i64| {
        of_hold(
            "inventory.hold.extended",
            json!({ "extensionCount": count }),
        )
    };
    let source = json!({ "orderId": "ord_1", "reservationRequestId": "rsv_1" });
    let more = json!({ "purpose": "order", "sourceRef": source });
    let converted = || of_hold("inventory.hold.converted", more.clone());
    let consumed = || of_hold("inventory.hold.consumed", json!({}));

    let whole = [
        placed("checkout"),
        extended(1),
        extended(2),
        converted(),
        consumed(),
    ];
    let hold = Hold {
        status: Status::Consumed,
        version: 5,
    };
    assert_eq!(fold(&whole), Ok(hold));
    assert_eq!(fold(&[placed("order")]).unwrap().status, Status::Active);
    for (name, events) in [
        ("none", vec![]),
        ("another purpose", vec![placed("channel")]),
        ("a checkout's", vec![placed("checkout")]),
        (
            "an extension too many",
            vec![placed("checkout"), extended(2), converted()],
        ),
        ("an extended order", vec![placed("order"), extended(1)]),
        ("twice an order's", vec![placed("order"), converted()]),
        (
            "after its end",
            vec![placed("order"), consumed(), consumed()],
        ),
    ] {
        assert_eq!(fold(&events), Err(Untold::Incomplete), "{name}");
    }
}

#[test]
fn a_reservation_was_made_or_refused_once() {
    let order = told(&[made()]).unwrap();
    let read = |events: &[_]| stock::reserved(&history(events), "ord_1", &order.declared[0]);
    let of = |kind: &'static str, more: Value| {
        (
            kind,
            with(with(request(), json!({ "orderId": "ord_1" })), more),
        )
    };
    let confirmed = || {
        of(
            "inventory.reservation.confirmed",
            json!({ "holdId": "hld_1" }),
        )
    };
    let refused = || {
        of(
            "inventory.reservation.rejected",
            json!({ "reason": "gone" }),
        )
    };
    let released = |hold: &str| {
        let more =
            json!({ "holdId": hold, "releasedAt": SINCE, "releaseReason": "order-cancelled" });
        of("inventory.reservation.released", more)
    };
    let foreign = json!({ "holdId": "hld_1", "orderId": "ord_2" });
    assert_eq!(read(&[refused()]), Ok(None));
    let kept = |released_for: Option<&str>| {
        Ok(Some(stock::Reserved {
            hold: "hld_1".to_owned(),
            released_for: released_for.map(str::to_owned),
        }))
    };
    assert_eq!(read(&[confirmed()]), kept(None));
    assert_eq!(
        read(&[confirmed(), released("hld_1")]),
        kept(Some("order-cancelled"))
    );
    for (name, events) in [
        ("none", vec![]),
        ("refused twice", vec![refused(), refused()]),
        ("released first", vec![released("hld_1")]),
        ("another hold", vec![confirmed(), released("hld_2")]),
        (
            "released twice",
            vec![confirmed(), released("hld_1"), released("hld_1")],
        ),
        (
            "another order's",
            vec![of("inventory.reservation.confirmed", foreign)],
        ),
    ] {
        assert_eq!(read(&events), Err(Untold::Incomplete), "{name}");
    }
}
