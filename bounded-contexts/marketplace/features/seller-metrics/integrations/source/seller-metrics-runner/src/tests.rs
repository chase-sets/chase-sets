use super::policy::{self, Candidate, LAUNCH, Outcome, Policy};
use super::*;
use serde_json::json;

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
        version: 1,
        position: 1,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-01T10:00:00.000Z".into(),
        occurred_at: "2026-12-01T10:00:00.000Z".into(),
        trace_id: None,
    }
}

fn s(v: &str) -> Option<String> {
    Some(v.into())
}

#[test]
fn the_recompute_statements_are_the_incumbents() {
    let incumbent = include_str!("../../../../read-model/projection.ts").replace("\r\n", "\n");
    // The condition of a held order is a text of its own there, for the time it is asked about.
    let (_, held) = incumbent
        .split_once("const heldAtSql = (at: string) => `")
        .unwrap();
    let (held, _) = held.split_once("`;\n").unwrap();
    let held = held.replace("${at}", "o.cancelled_at");
    let asked = "${heldAtSql(\"o.cancelled_at\")}";
    assert_eq!(incumbent.matches("${heldAtSql(").count(), 1);
    let incumbent = incumbent.replace(asked, &held);
    for sql in [
        ORDER_COUNTS_SQL,
        SHIPMENT_COUNTS_SQL,
        SUPPORT_COUNTS_SQL,
        SUMMARY_SQL,
    ] {
        assert!(incumbent.contains(&format!("`{sql}`")), "{sql}");
    }
}

#[test]
fn the_sellers_of_a_dispute_are_the_incumbents() {
    let incumbent = include_str!("../../payment-dispute-source.ts").replace("\r\n", "\n");
    assert!(incumbent.contains(&format!("`{DISPUTED_SELLERS_SQL}`")));
}

#[test]
fn an_order_creation_upserts_and_refreshes_its_seller_at_the_recorded_time() {
    let step = plan(&fact(
        ORDER_CREATED,
        json!({"orderId": "ord_1", "sellerAccountId": "acc_1", "extra": [1]}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(step.sql, ORDER_CREATED_SQL);
    assert_eq!(
        step.values,
        [s("ord_1"), s("acc_1"), s("2026-12-01T10:00:00.000Z")]
    );
    assert_eq!(step.refresh, Refresh::Seller(s("acc_1")));
    assert_eq!(step.now.string.as_deref(), Some("2026-12-01T10:00:00.000Z"));
}

#[test]
fn updates_refresh_the_returned_seller_at_the_payload_time() {
    let ready = plan(&fact(
        ORDER_READY,
        json!({"orderId": "ord_1", "readyForFulfillmentAt": "2026-12-02T00:00:00Z"}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(ready.values, [s("ord_1"), s("2026-12-02T00:00:00Z")]);
    assert_eq!(ready.refresh, Refresh::Returned);
    let cancelled = plan(&fact(
        ORDER_CANCELLED,
        json!({"orderId": 7, "cancelledAt": 20261202, "reason": true}),
    ))
    .unwrap()
    .unwrap();
    // Numbers and booleans bind as their text; a numeric time is no string.
    assert_eq!(cancelled.values, [s("7"), s("20261202"), s("true")]);
    assert_eq!(cancelled.now.string, None);
    let dispatched = plan(&fact(SHIPMENT_DISPATCHED, json!({"shipmentId": "shp_1"})))
        .unwrap()
        .unwrap();
    assert_eq!(dispatched.values, [s("shp_1"), None]);
    let created = plan(&fact(
        SHIPMENT_CREATED,
        json!({"shipmentId": "shp_1", "orderId": "ord_1", "sellerAccountId": "acc_1", "createdAt": "2026-12-02T00:00:00Z"}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(created.refresh, Refresh::None);
}

#[test]
fn a_support_resolution_keeps_only_a_known_responsibility() {
    let step = |resolution: Value| {
        plan(&fact(
            SUPPORT_RESOLVED,
            json!({"supportRequestId": "sr_1", "orderId": "ord_1", "sellerAccountId": "acc_1", "resolution": resolution}),
        ))
    };
    let known = step(json!({"resolutionType": "refund", "resolvedAt": "2026-12-03T00:00:00Z", "responsibility": "seller"}))
        .unwrap()
        .unwrap();
    assert_eq!(
        known.values,
        [
            s("sr_1"),
            s("ord_1"),
            s("acc_1"),
            s("refund"),
            None,
            s("seller"),
            s("2026-12-03T00:00:00Z")
        ]
    );
    let unknown = step(json!({"responsibility": "Seller"})).unwrap().unwrap();
    assert_eq!(unknown.values[5], None);
    // A primitive resolution reads every member as undefined.
    let primitive = step(json!("closed")).unwrap().unwrap();
    assert_eq!(primitive.values[3..], [None, None, None, None]);
    // Reading a member of a missing or null resolution throws.
    assert_eq!(step(Value::Null), Err(Stop::Poison));
    assert_eq!(
        plan(&fact(SUPPORT_RESOLVED, json!({"orderId": "ord_1"}))),
        Err(Stop::Poison)
    );
}

#[test]
fn refusals() {
    assert_eq!(plan(&fact(ORDER_CREATED, json!([1]))), Err(Stop::Data));
    assert_eq!(
        plan(&fact(ORDER_CREATED, json!({"orderId": {"id": 1}}))),
        Err(Stop::Bind("orderId"))
    );
    assert_eq!(plan(&fact("ordering.order.paid", json!(5))), Ok(None));
}

#[test]
fn rates_match_to_fixed_4_including_exact_ties() {
    // Node's (n / d).toFixed(4). 1/32, 3/64 and 11/32 are exact ties that
    // Rust's `{:.4}` rounds to even.
    for (n, d, expected) in [
        (1, 32, "0.0313"),
        (1, 3, "0.3333"),
        (2, 3, "0.6667"),
        (1, 1, "1.0000"),
        (0, 5, "0.0000"),
        (5, 2, "2.5000"),
        (1, 20000, "0.0001"),
        (3, 64, "0.0469"),
        (1, 160, "0.0063"),
        (7, 10, "0.7000"),
        (1, 7, "0.1429"),
        (13, 15, "0.8667"),
        (1, 80000, "0.0000"),
        (1, 2147483647, "0.0000"),
        (2147483647, 1, "2147483647.0000"),
        (123, 456, "0.2697"),
        (11, 32, "0.3438"),
    ] {
        assert_eq!(rate(n, d).as_deref(), Some(expected), "{n}/{d}");
    }
    assert_eq!(rate(3, 0), None);
    assert_eq!(format!("{:.4}", 1.0f64 / 32.0), "0.0312");
}

#[test]
fn the_summary_writes_counts_rates_and_time_or_refuses_a_double_count() {
    let counts = Counts {
        orders_created: 32,
        seller_cancelled: 1,
        shipments_dispatched: 3,
        shipments_on_time: 2,
        resolved: 4,
        resolved_orders: 3,
        seller_responsible_orders: 2,
        missing_responsibility: 1,
    };
    assert_eq!(
        summary("acc_1", 90, &counts, "2026-12-01T10:00:00.000Z").unwrap(),
        [
            s("acc_1"),
            s("90"),
            s("32"),
            s("1"),
            s("0.0313"),
            s("3"),
            s("2"),
            s("0.6667"),
            s("4"),
            s("2"),
            s("0.0625"),
            s("1"),
            s("2026-12-01T10:00:00.000Z")
        ]
    );
    let none = summary("acc_1", 90, &Counts::default(), "t").unwrap();
    assert_eq!((&none[4], &none[7], &none[10]), (&None, &None, &None));
    let doubled = Counts {
        resolved_orders: 1,
        seller_responsible_orders: 2,
        ..counts
    };
    assert_eq!(summary("acc_1", 90, &doubled, "t"), None);
}

#[test]
fn date_parse_of_iso_instants() {
    // Node's Date.parse of each text.
    for (text, ms) in [
        ("2026-12-20T10:00:00Z", 1797760800000),
        ("2026-12-20T10:00:00.123456Z", 1797760800123),
        ("2026-12-20T10:00:00.9+05:30", 1797741000900),
        ("2024-02-29T23:59:59.999-00:30", 1709252999999),
        ("1969-12-31T23:59:59.5Z", -500),
    ] {
        assert_eq!(policy::instant(text), Some(ms), "{text}");
    }
    // Normalized or non-ISO forms V8 may still accept are not reproduced.
    for text in [
        "2026-02-30T00:00:00Z",
        "2026-12-20T24:00:00Z",
        "2026-12-20 10:00:00+00",
        "2026-12-20T10:00:00",
        "2026-12-20",
    ] {
        assert_eq!(policy::instant(text), None, "{text}");
    }
}

fn candidate(value: Value, from: i64, until: Option<i64>) -> Candidate {
    Candidate {
        value,
        from_ms: Some(from),
        until_ms: Some(until),
    }
}

fn valid(days: i64) -> Value {
    json!({"windowDays": days, "minDisplayOrderCount": 10, "dispatchWindowHours": 24, "buyerFacingChipsEnabled": false})
}

#[test]
fn the_first_candidate_covering_the_instant_wins_else_the_launch_value() {
    let rows = [
        candidate(valid(30), 200, None),
        candidate(valid(60), 100, Some(200)),
        candidate(json!("broken"), 0, Some(100)),
    ];
    let policy = |days| {
        Outcome::Value(Policy {
            window_days: days,
            min_display_order_count: 10,
            dispatch_window_hours: 24,
            buyer_facing_chips_enabled: false,
        })
    };
    assert_eq!(policy::resolve(&rows, Some(200)), policy(30));
    assert_eq!(policy::resolve(&rows, Some(199)), policy(60));
    assert_eq!(policy::resolve(&rows, Some(99)), Outcome::Throw);
    assert_eq!(policy::resolve(&rows, Some(-1)), Outcome::Value(LAUNCH));
    assert_eq!(policy::resolve(&rows, None), Outcome::Unknown);
    assert_eq!(policy::resolve(&[], None), Outcome::Value(LAUNCH));
    let unrendered = Candidate {
        value: valid(30),
        from_ms: None,
        until_ms: Some(None),
    };
    assert_eq!(policy::resolve(&[unrendered], Some(5)), Outcome::Unknown);
}

#[test]
fn decoding_follows_number_coercion_in_field_order() {
    let decode = |v: Value| policy::decode(&v);
    let with = |key: &str, value: Value| {
        let mut v = valid(30);
        v[key] = value;
        decode(v)
    };
    assert!(matches!(decode(valid(7)), Outcome::Value(_)));
    assert_eq!(decode(valid(6)), Outcome::Throw);
    assert_eq!(with("windowDays", json!(30.5)), Outcome::Throw);
    assert_eq!(with("windowDays", Value::Null), Outcome::Throw);
    // Number(true) is 1, in range for the display count and dispatch hours.
    let read = Policy {
        window_days: 30,
        min_display_order_count: 10,
        dispatch_window_hours: 24,
        buyer_facing_chips_enabled: false,
    };
    for (key, value, read) in [
        (
            "minDisplayOrderCount",
            json!(true),
            Policy {
                min_display_order_count: 1,
                ..read
            },
        ),
        (
            "dispatchWindowHours",
            json!(true),
            Policy {
                dispatch_window_hours: 1,
                ..read
            },
        ),
        (
            "buyerFacingChipsEnabled",
            json!(true),
            Policy {
                buyer_facing_chips_enabled: true,
                ..read
            },
        ),
    ] {
        assert_eq!(with(key, value), Outcome::Value(read), "{key}");
    }
    assert_eq!(with("windowDays", json!({})), Outcome::Throw);
    assert_eq!(with("windowDays", json!("30")), Outcome::Unknown);
    assert_eq!(with("dispatchWindowHours", json!([24])), Outcome::Unknown);
    assert_eq!(with("buyerFacingChipsEnabled", json!(0)), Outcome::Throw);
    // An earlier throw decides before a later unknown, and the reverse.
    let mut both = valid(30);
    both["windowDays"] = json!(1);
    both["dispatchWindowHours"] = json!("24");
    assert_eq!(decode(both.clone()), Outcome::Throw);
    both["windowDays"] = json!("30");
    both["dispatchWindowHours"] = json!(0);
    assert_eq!(decode(both), Outcome::Unknown);
    let mut missing = valid(30);
    missing
        .as_object_mut()
        .unwrap()
        .remove("minDisplayOrderCount");
    assert_eq!(decode(missing), Outcome::Throw);
    assert_eq!(decode(json!([1])), Outcome::Throw);
}
