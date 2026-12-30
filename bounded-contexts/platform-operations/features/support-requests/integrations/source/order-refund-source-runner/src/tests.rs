use crate::plan::{self, Order, Payment, Stop};
use crate::{CAPTURED, CREATED, REFUNDED};
use crate::{
    ORDERING, ORDERING_EVENT_TYPES, ORDERING_ORDER, PAYMENTS, PAYMENTS_EVENT_TYPES, PAYMENTS_ORDER,
};
use chase_sets_projection_runner::{Cascades, Replay};
use serde_json::{Value, json};

const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn runner<'a>(contract: &'a Value, replay: &Replay) -> &'a Value {
    let found: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| {
            r["projectionName"] == json!(replay.projection)
                && r["sourceContextName"] == json!(replay.source)
        })
        .collect();
    let [s] = found.as_slice() else {
        panic!("one {} runner", replay.source);
    };
    s
}

#[test]
fn replays_both_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (ORDERING, &ORDERING_EVENT_TYPES[..], ORDERING_ORDER),
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(s["checkpointBatchSize"], json!(100));
        assert_eq!(s["order"], json!(order));
        assert_eq!(replay.checkpoint_stride.get(), 100);
        assert!(matches!(replay.cascades, Cascades::Disabled));
        for unset in [
            "projectionCascadeChunkSize",
            "projectionTransactionTimeoutMs",
            "projectionStatementTimeoutMs",
            "streamPrefixes",
        ] {
            assert_eq!(s[unset], json!("<undefined>"), "{unset}");
        }
        assert_eq!(s["inlineApply"], json!(false));
        assert_eq!(s["eventTypes"], json!(events));
        assert_eq!(replay.event_types, events);
        let handlers: Vec<&String> = s["handlers"].as_object().unwrap().keys().collect();
        let mut named: Vec<_> = events.iter().collect();
        named.sort();
        assert_eq!(handlers, named);
    }
    const { assert!(ORDERING_ORDER < PAYMENTS_ORDER) };

    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(ORDERING.projection))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one order refund source group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([ORDERING.source, PAYMENTS.source])
    );
    assert!(group["projectionRevision"].is_null());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    let subscriptions = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(ORDERING.projection))
        .count();
    assert_eq!(subscriptions, 2);
}

/// The incumbent's text between two marks, by its FNV-1a hash.
#[test]
fn the_incumbent_still_reads_the_facts_this_way() {
    let source = include_str!("../../order-refund-source-projection.ts").replace('\r', "");
    let money =
        include_str!("../../../../../../../../contracts/primitives/money.ts").replace('\r', "");
    let hash = |text: &str, from: &str, to: &str| {
        let start = text.find(from).unwrap();
        let end = start + text[start..].find(to).unwrap();
        text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            })
    };
    assert_eq!(
        [
            hash(
                &source,
                "  if (sourceContextName",
                "async function recordOrder"
            ),
            hash(
                &source,
                "async function recordOrder",
                "return cents === null"
            ),
            hash(
                &money,
                "function parseMoneyCents",
                "function toIntegerBigInt"
            ),
        ],
        [
            0x5b45_5312_cd3c_a4fd,
            0x8300_6ae4_4f89_619b,
            0x55fb_f49e_53d9_c8ca
        ],
        "read the changed text, then the pin"
    );
}

fn some(text: &str) -> Option<String> {
    Some(text.into())
}

#[test]
fn an_order_keeps_its_line_names_and_the_amounts_that_are_some() {
    let order = plan::order(&json!({
        "orderId": "ord_1",
        "lines": [{ "lineId": "a" }, null, 3, { "lineId": 4 }, { "lineId": "b" }],
        "itemSubtotalAmount": "10",
        "salesTaxAmount": " 0.8 ",
        "taxSnapshot": { "taxableAmount": "007.25" },
        "totalAmount": "12.345",
    }));
    let expected = Order {
        order: some("ord_1"),
        lines: r#"["a","b"]"#.into(),
        subtotal: some("10.00"),
        sales_tax: some("0.80"),
        taxable: some("7.25"),
        total: None,
    };
    assert_eq!(order, Ok(expected));
    let none = Order {
        order: None,
        lines: "[]".into(),
        subtotal: None,
        sales_tax: None,
        taxable: None,
        total: None,
    };
    for odd in [
        json!([]),
        json!("order"),
        json!({ "lines": {}, "taxSnapshot": ["1.00"], "totalAmount": 12 }),
    ] {
        assert_eq!(plan::order(&odd), Ok(none.clone()));
    }
    assert_eq!(plan::order(&Value::Null), Err(Stop::Poison("payload")));
    let named = json!({ "orderId": { "id": 1 } });
    assert_eq!(plan::order(&named), Err(Stop::Stall("orderId")));
}

#[test]
fn an_amount_is_one_that_money_takes() {
    let total = |text: &str| plan::order(&json!({ "totalAmount": text })).unwrap().total;
    for (text, amount) in [
        ("0", "0.00"),
        ("000.5", "0.50"),
        ("9999999999.99", "9999999999.99"),
        ("0009999999999", "9999999999.00"),
    ] {
        assert_eq!(total(text), some(amount), "{text}");
    }
    for none in [
        "",
        ".5",
        "5.",
        "-1.00",
        "+1",
        "1e2",
        "1.005",
        "10000000000",
        "1 0",
        "\u{661}",
    ] {
        assert_eq!(total(none), None, "{none}");
    }
}

#[test]
fn a_payment_writes_a_row_for_each_of_its_orders() {
    let row = |order: &str, value: Option<&str>| Payment {
        payment: some("pay_1"),
        order: some(order),
        value: value.map(String::from),
    };
    let fact = |key: &str, value: Value| {
        let mut fact = json!({ "paymentId": "pay_1", "orderIds": ["a", 7, "b"] });
        fact[key] = value;
        fact
    };
    // The first entry of an order counts, also one without an amount.
    let amounts = json!([null, { "orderId": "a" }, { "orderId": "a", "amount": "1" },
        { "orderId": "b", "amount": "2.5" }]);
    assert_eq!(
        plan::payments(CREATED, &fact("orderRefundCaps", amounts.clone())),
        Ok(vec![row("a", None), row("b", Some("2.50"))])
    );
    assert_eq!(
        plan::payments(REFUNDED, &fact("refundedOrderAmounts", amounts)),
        Ok(vec![row("b", Some("2.50"))])
    );
    let at = "2026-12-01T03:00:00.000Z";
    assert_eq!(
        plan::payments(CAPTURED, &fact("capturedAt", json!(at))),
        Ok(vec![row("a", Some(at)), row("b", Some(at))])
    );
    assert_eq!(
        plan::payments(REFUNDED, &json!({ "orderIds": "a" })),
        Ok(vec![])
    );
    assert_eq!(plan::payments(CREATED, &json!(4)), Ok(vec![]));
    assert_eq!(
        plan::payments(CREATED, &Value::Null),
        Err(Stop::Poison("payload"))
    );
    // A payment that names no order that is one is not read further.
    let odd = |orders: Value| json!({ "paymentId": [], "orderIds": orders });
    assert_eq!(plan::payments(CREATED, &odd(json!([1]))), Ok(vec![]));
    let named = plan::payments(CREATED, &odd(json!(["a"])));
    assert_eq!(named, Err(Stop::Stall("paymentId")));
    assert_eq!(plan::payments(REFUNDED, &odd(json!(["a"]))), Ok(vec![]));
}
