use super::*;
use crate::facts::{
    CAPTURE_ANOMALIES, Capture, MISMATCHES, Order, PAYOUT_FIELDS, REFUND_ANOMALIES, Refund, Sale,
    admit, capture, capture_anomalies, cents, classification_inputs, order_cancelled,
    order_created, refund, sale_anomalies,
};
use crate::sql::*;
use serde_json::{Map, Value, json};

const AT: &str = "2026-12-01T00:00:00.000Z";
const LATER: &str = "2026-12-02T00:00:00.000Z";

fn data(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        other => panic!("not an object: {other}"),
    }
}

/// The base with some members replaced; a null replacement stays a null.
fn with(base: Value, changes: Value) -> Map<String, Value> {
    let mut base = data(base);
    base.extend(data(changes));
    base
}

fn without(base: Value, name: &str) -> Map<String, Value> {
    let mut base = data(base);
    base.remove(name);
    base
}

fn created() -> Value {
    json!({
        "orderId": "ord_1",
        "sellerAccountId": "acc_seller",
        "itemSubtotalAmount": "100.00",
        "shippingChargeAmount": "5.00",
        "shippingAllowanceAmount": "1.00",
        "salesTaxAmount": "8.25",
        "authenticityPlanSnapshot": null,
        "protectionAmount": "2.00",
        "protectionAllowanceAmount": "0.50",
        "protectionOverageAmount": "1.50",
        "totalAmount": "115.25",
        "lines": [{
            "lineId": "line_1",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }],
            "quantity": 2,
            "lineTotalAmount": "100.00",
            "gradedCard": { "gradingCompany": "PSA", "grade": "10", "certificationNumber": "1" },
        }],
    })
}

fn payout(order: &str) -> Value {
    json!({
        "orderId": order,
        "sellerAccountId": "acc_seller",
        "marketplaceSalesFeeAmount": "10.00",
        "sellerItemNetAmount": "90.00",
        "shippingAllowanceAmount": "1.00",
        "sellerShippingPayoutAmount": "4.00",
        "protectionAmount": "2.00",
        "protectionAllowanceAmount": "0.50",
        "protectionOverageAmount": "1.50",
        "sellerPayoutAmount": "94.00",
    })
}

fn captured() -> Value {
    json!({
        "paymentId": "pay_1",
        "orderIds": ["ord_1"],
        "sellerPayouts": [payout("ord_1")],
        "currencyCode": "usd",
        "capturedAt": AT,
    })
}

fn refunded() -> Value {
    json!({
        "paymentId": "pay_1",
        "orderIds": ["ord_1"],
        "refundedOrderAmounts": [
            { "orderId": "ord_1", "amount": "20.00" },
            { "orderId": "ord_2", "amount": "bad" },
        ],
        "orderRefundCaps": [{ "orderId": "ord_1", "amount": "115.25" }],
        "currencyCode": "usd",
        "refundedAt": LATER,
    })
}

fn order() -> Order {
    order_created(&data(created()), None, 1).unwrap()
}

fn held(event: &Map<String, Value>) -> Capture {
    capture(event, "ord_1", &capture_anomalies(event), AT, 3)
}

#[test]
fn only_canonical_money_has_cents() {
    for (text, value) in [
        ("0.00", 0),
        ("0.05", 5),
        ("12.30", 1230),
        ("9999999999.99", 999_999_999_999),
    ] {
        assert_eq!(cents(text), Some(value), "{text}");
    }
    for text in [
        "",
        "1",
        "1.5",
        "1.500",
        "01.00",
        "00.00",
        "-1.00",
        "+1.00",
        " 1.00",
        "1.00 ",
        "1,000.00",
        ".50",
        "1.",
        "1.0a",
        "10000000000.00",
        "1.00.00",
        "\u{0661}.00",
        "1.00\n",
    ] {
        assert_eq!(cents(text), None, "{text:?}");
    }
}

#[test]
fn a_sound_capture_has_no_atomic_anomaly() {
    assert_eq!(capture_anomalies(&data(captured())), Vec::<String>::new());
}

#[test]
fn a_capture_names_its_defects_in_the_vocabularys_order() {
    let mut short = data(payout("ord_1"));
    short.insert("protectionAmount".into(), json!(2));
    let mut loose = data(payout("ord_1"));
    loose.insert("sellerPayoutAmount".into(), json!("94"));
    for (event, expected) in [
        (
            without(captured(), "paymentId"),
            vec!["source-field-missing"],
        ),
        (
            without(captured(), "capturedAt"),
            vec!["source-field-missing"],
        ),
        (
            with(captured(), json!({ "currencyCode": "" })),
            vec!["source-field-missing"],
        ),
        (
            with(captured(), json!({ "currencyCode": "USD" })),
            vec!["currency-invalid"],
        ),
        (
            with(captured(), json!({ "orderIds": ["ord_1", "ord_1"] })),
            vec!["duplicate-capture-order-id"],
        ),
        (
            with(captured(), json!({ "orderIds": ["ord_1", 7] })),
            vec!["source-field-missing"],
        ),
        (
            with(captured(), json!({ "orderIds": [] })),
            vec!["extra-payout-component", "source-field-missing"],
        ),
        (
            with(captured(), json!({ "sellerPayouts": null })),
            vec!["missing-payout-component", "source-field-missing"],
        ),
        (
            with(
                captured(),
                json!({ "sellerPayouts": [payout("ord_1"), payout("ord_1")] }),
            ),
            vec!["duplicate-payout-component"],
        ),
        (
            with(
                captured(),
                json!({ "sellerPayouts": [payout("ord_1"), "x"] }),
            ),
            vec!["source-field-missing"],
        ),
        (
            with(
                captured(),
                json!({ "sellerPayouts": [Value::Object(short)] }),
            ),
            vec!["source-field-missing"],
        ),
        (
            with(
                captured(),
                json!({ "sellerPayouts": [Value::Object(loose)] }),
            ),
            vec!["canonical-money-invalid"],
        ),
        (
            with(
                captured(),
                json!({ "orderIds": ["ord_1", "ord_2"], "sellerPayouts": [payout("ord_1"), payout("ord_3")], "currencyCode": "eur" }),
            ),
            vec![
                "extra-payout-component",
                "missing-payout-component",
                "currency-invalid",
            ],
        ),
    ] {
        assert_eq!(capture_anomalies(&event), expected, "{event:?}");
    }
}

#[test]
fn a_capture_keeps_only_an_orders_sole_payout() {
    let one = held(&data(captured()));
    assert_eq!(one.payout_seller.as_deref(), Some("acc_seller"));
    assert_eq!(one.payout.unwrap()[0], json!("10.00"));
    assert_eq!(
        (one.occurred_at.as_deref(), one.version),
        (Some(AT), Some(3))
    );
    let two = held(&with(
        captured(),
        json!({ "sellerPayouts": [payout("ord_1"), payout("ord_1")] }),
    ));
    assert_eq!((two.payout, two.payout_seller), (None, None));
    // Without its own time a capture has the event's.
    let timeless = capture(&without(captured(), "capturedAt"), "ord_1", &[], LATER, 3);
    assert_eq!(timeless.occurred_at.as_deref(), Some(LATER));
}

#[test]
fn a_refund_reads_only_the_affected_orders_entries() {
    let members = ["ord_1".to_owned()];
    let sound = refund(&data(refunded()), "ord_1", Some(&members), AT, 5);
    assert_eq!(
        sound,
        Refund {
            total: Some(2000),
            cap: Some(11525),
            observed_at: Some(LATER.into()),
            anomalies: Vec::new(),
            version: Some(5),
        }
    );
    // Before a capture the membership is not known, so it is not judged.
    assert_eq!(refund(&data(refunded()), "ord_1", None, AT, 5), sound);
    let amount = |amounts: Value| with(refunded(), json!({ "refundedOrderAmounts": amounts }));
    for (event, membership, expected) in [
        (
            data(refunded()),
            Some(&[][..]),
            vec!["refund-order-membership-invalid"],
        ),
        (
            with(refunded(), json!({ "orderIds": ["ord_1", "ord_1"] })),
            None,
            vec!["duplicate-refund-order-id"],
        ),
        (
            amount(json!([])),
            None,
            vec!["missing-refunded-amount-entry"],
        ),
        (
            amount(json!(null)),
            None,
            vec!["missing-refunded-amount-entry", "source-field-missing"],
        ),
        (
            amount(json!([
                { "orderId": "ord_1", "amount": "1.00" },
                { "orderId": "ord_1", "amount": "1.00" },
            ])),
            None,
            vec!["duplicate-refunded-amount-entry"],
        ),
        (
            amount(json!([{ "orderId": "ord_1", "amount": 1 }])),
            None,
            vec!["source-field-missing"],
        ),
        (
            amount(json!([{ "orderId": "ord_1", "amount": "1.0" }])),
            None,
            vec!["canonical-money-invalid"],
        ),
        (
            with(
                refunded(),
                json!({ "orderRefundCaps": [], "currencyCode": "cad" }),
            ),
            None,
            vec!["missing-refund-cap-entry", "currency-invalid"],
        ),
    ] {
        let found = refund(&event, "ord_1", membership, AT, 5);
        assert_eq!(found.anomalies, expected, "{event:?}");
        assert_eq!((found.total, found.cap), (None, None));
    }
}

#[test]
fn a_capture_that_does_not_name_a_refunded_order_voids_its_amounts() {
    let sound = refund(&data(refunded()), "ord_1", None, AT, 5);
    let outside = sound.clone().outside_membership();
    assert_eq!((outside.total, outside.cap), (None, None));
    assert_eq!(outside.anomalies, ["refund-order-membership-invalid"]);
    assert_eq!(
        (outside.observed_at, outside.version),
        (sound.observed_at, sound.version)
    );
}

#[test]
fn an_orders_no_fee_is_only_an_explicit_null() {
    assert_eq!(order().money[4].as_deref(), Some("0.00"));
    for (plan, fee) in [
        (json!({ "feeAmount": "3.00" }), Some("3.00")),
        (json!({ "feeAmount": "" }), None),
        (json!({}), None),
        (json!("none"), None),
    ] {
        let event = with(created(), json!({ "authenticityPlanSnapshot": plan }));
        assert_eq!(
            order_created(&event, None, 1).unwrap().money[4].as_deref(),
            fee
        );
    }
    let absent = without(created(), "authenticityPlanSnapshot");
    assert_eq!(order_created(&absent, None, 1).unwrap().money[4], None);
}

#[test]
fn the_classification_inputs_are_the_policys_fields() {
    let lines = created()["lines"].clone();
    assert_eq!(
        classification_inputs(Some(&lines)).unwrap(),
        json!([{
            "lineId": "line_1",
            "catalogItemId": "cat_1",
            "productId": "prd_1",
            "selectedOptions": [{ "dimensionId": "d", "optionId": "o" }],
            "quantity": 2,
            "lineTotalAmount": "100.00",
            "gradedCard": { "gradingCompany": "PSA", "grade": "10" },
        }])
    );
    // What is absent is empty, a scalar is its text, and what is not a record is left out.
    assert_eq!(
        classification_inputs(Some(&json!([
            "x",
            { "lineId": 7, "productId": true, "quantity": "2", "selectedOptions": [null, {}], "gradedCard": [] },
        ])))
        .unwrap(),
        json!([{
            "lineId": "7",
            "catalogItemId": "",
            "productId": "true",
            "selectedOptions": [{ "dimensionId": "", "optionId": "" }],
            "quantity": 0,
            "lineTotalAmount": "",
            "gradedCard": null,
        }])
    );
    assert_eq!(classification_inputs(None).unwrap(), json!([]));
    assert_eq!(
        classification_inputs(Some(&json!([{ "lineId": ["a"] }]))),
        Err(Stop::Coercion("lineId"))
    );
}

#[test]
fn a_cancellation_and_a_creation_keep_each_others_facts() {
    let cancel = data(json!({ "orderId": "ord_1", "cancelledAt": LATER }));
    let alone = order_cancelled(&cancel, None, AT, 2);
    assert_eq!((alone.created, alone.cancelled), (None, Some(2)));
    assert_eq!(alone.seller, None);
    assert_eq!(alone.money, <[Option<String>; 9]>::default());
    let after = order_cancelled(&cancel, Some(order()), AT, 2);
    // Either order of the two events ends in the same facts.
    assert_eq!(
        order_created(&data(created()), Some(&alone), 1).unwrap(),
        after
    );
    assert_eq!(after.money, order().money);
    assert_eq!(after.cancelled_at.as_deref(), Some(LATER));
    assert_eq!(
        after.binds().last().unwrap().as_deref(),
        Some("cancelled-awaiting-capture")
    );
    assert_eq!(
        order().binds().last().unwrap().as_deref(),
        Some("awaiting-capture")
    );
    let timeless = order_cancelled(&data(json!({ "orderId": "ord_1" })), None, AT, 2);
    assert_eq!(timeless.cancelled_at.as_deref(), Some(AT));
}

#[test]
fn money_is_admitted_whole_or_not_at_all() {
    let capture = held(&data(captured()));
    let payout = capture.payout.unwrap();
    let money = order().money;
    let sound = admit(Some(&money), Some(&payout), Some("usd"));
    assert_eq!(
        sound.money,
        Some([
            10000, 500, 825, 0, 200, 50, 150, 11525, 1000, 9000, 100, 400, 9400
        ])
    );
    assert!(sound.order_side.is_empty() && sound.mismatches.is_empty());
    for currency in [None, Some("eur")] {
        assert_eq!(admit(Some(&money), Some(&payout), currency).money, None);
    }
    assert_eq!(admit(None, Some(&payout), Some("usd")), Default::default());
    assert_eq!(admit(Some(&money), None, Some("usd")), Default::default());

    let mut absent = money.clone();
    absent[3] = None;
    absent[4] = Some("1".into());
    let refused = admit(Some(&absent), Some(&payout), Some("usd"));
    assert_eq!(
        refused.order_side,
        ["canonical-money-invalid", "source-field-missing"]
    );
    assert_eq!((refused.money, refused.mismatches.len()), (None, 0));

    // Each amount both sides state, changed on the payout's side alone.
    for (field, mismatch) in [(0, 0), (1, 0), (2, 1), (4, 2), (5, 3), (6, 4)] {
        let mut other = payout.clone();
        other[field] = json!("7.77");
        let refused = admit(Some(&money), Some(&other), Some("usd"));
        assert_eq!(refused.mismatches, [MISMATCHES[mismatch]], "{field}");
        assert_eq!(refused.money, None);
    }
}

#[test]
fn a_sales_seller_is_judged_only_once_its_order_is_known() {
    let none: [String; 0] = [];
    let judge = |seller, paid| sale_anomalies(&none, seller, paid, &none);
    assert!(judge(None, Some("a")).is_empty());
    assert_eq!(judge(Some(None), Some("a")), ["source-field-missing"]);
    assert_eq!(judge(Some(Some("b")), Some("a")), ["seller-mismatch"]);
    assert!(judge(Some(Some("a")), Some("a")).is_empty());
    assert!(judge(Some(Some("a")), None).is_empty());
}

#[test]
fn a_sale_moves_through_its_states_and_converges() {
    let capture = held(&data(captured()));
    let refund = refund(&data(refunded()), "ord_1", None, AT, 5);
    let waiting = Sale::of(Some(&order()), Capture::default(), refund.clone());
    assert_eq!(waiting.state, "awaiting-capture");
    assert!(!waiting.completed());
    let unordered = Sale::of(None, capture.clone(), Refund::default());
    assert_eq!(unordered.state, "awaiting-order");
    assert_eq!(
        (unordered.seller.as_deref(), &unordered.inputs),
        (None, &json!([]))
    );
    // A cancellation alone is not the order.
    let cancelled = order_cancelled(&data(json!({ "orderId": "ord_1" })), None, AT, 2);
    assert_eq!(
        Sale::of(Some(&cancelled), capture.clone(), Refund::default()).state,
        "awaiting-order"
    );
    let done = Sale::of(Some(&order()), capture.clone(), refund.clone());
    assert_eq!(done.state, "captured");
    assert_eq!((done.money[0], done.refunded), (Some(10000), Some(2000)));
    // Each row holds what the other side needs to complete it.
    assert_eq!(
        Sale::of(Some(&order()), unordered.capture(), refund.clone()),
        done
    );
    assert_eq!(Sale::of(Some(&order()), capture, waiting.refund()), done);
    assert_eq!(done.binds().unwrap().len(), 40);

    let other = with(created(), json!({ "sellerAccountId": "acc_other" }));
    let mismatch = Sale::of(
        Some(&order_created(&other, None, 1).unwrap()),
        held(&data(captured())),
        refund,
    );
    assert_eq!(mismatch.state, "captured-unreconciled");
    assert_eq!(mismatch.anomalies, ["seller-mismatch"]);
    assert_eq!(mismatch.money, [None; 13]);
    assert!(mismatch.completed());
}

#[test]
fn a_payout_without_a_seller_is_not_read_back() {
    let mut unsold = data(payout("ord_1"));
    unsold.remove("sellerAccountId");
    let event = with(
        captured(),
        json!({ "sellerPayouts": [Value::Object(unsold)] }),
    );
    let row = Sale::of(None, held(&event), Refund::default());
    assert_eq!(row.payout[0], json!("10.00"));
    assert_eq!(row.capture().payout, None);
}

#[test]
fn an_amount_that_is_not_text_is_bound_as_its_text() {
    let row = |amount: Value| {
        let mut odd = data(payout("ord_1"));
        odd.insert("sellerPayoutAmount".into(), amount);
        let event = with(captured(), json!({ "sellerPayouts": [Value::Object(odd)] }));
        Sale::of(None, held(&event), Refund::default()).binds()
    };
    assert_eq!(row(json!(94.5)).unwrap()[12].as_deref(), Some("94.5"));
    assert_eq!(row(json!(null)).unwrap()[12], None);
    assert_eq!(row(json!({})), Err(Stop::Coercion("sellerPayoutAmount")));
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

fn pin(text: &str) -> (usize, u64) {
    (text.len(), fnv(text))
}

/// Every statement is the incumbent's text, and the whole file that binds
/// them, with the money reader, is pinned, so a change to either fails until
/// the port is revisited.
#[test]
fn the_statements_and_rules_are_the_incumbent_text() {
    let lf = |text: &str| text.replace("\r\n", "\n");
    let projection = lf(include_str!("../../projection.ts"));
    for sql in [
        LOCK_ORDER_SQL,
        ORDER_FACT_SQL,
        SALE_SQL,
        MEMBERSHIP_SQL,
        CAPTURED_VERSION_SQL,
        REFUND_OBSERVED_SQL,
        INSERT_SALE_SQL,
        UPDATE_SALE_SQL,
        ORDER_PAYMENTS_SQL,
        INSERT_ORDER_FACT_SQL,
        UPDATE_ORDER_FACT_SQL,
    ] {
        assert_eq!(projection.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(projection.matches("db.query").count(), 11);
    let listed = |name: &str, members: &[&str]| {
        let members: String = members.iter().map(|m| format!("  \"{m}\",\n")).collect();
        assert!(
            projection.contains(&format!("export const {name} = [\n{members}] as const;")),
            "{name}"
        );
    };
    listed("CAPTURE_ANOMALY_ORDER", &CAPTURE_ANOMALIES);
    listed("REFUND_ANOMALY_ORDER", &REFUND_ANOMALIES);
    listed("RECONCILIATION_MISMATCH_ORDER", &MISMATCHES);
    listed("CAPTURE_PAYOUT_MONEY_FIELDS", &PAYOUT_FIELDS);
    assert_eq!(
        [
            pin(&projection),
            pin(&lf(include_str!(
                "../../../../../../../contracts/primitives/money.ts"
            ))),
        ],
        [
            (58003, 0x0516_2514_04fe_fbec),
            (9338, 0xb2c7_50b5_4777_6ecb)
        ],
        "the incumbent projection changed: revisit the port"
    );
}

const MEMBERS: [(Replay, u32, Option<&str>, &str); 2] = [
    (
        ORDERS,
        ORDERS_ORDER,
        None,
        "buildOrderingSellerComplianceSalesProjectionHandlers",
    ),
    (
        PAYMENTS,
        PAYMENTS_ORDER,
        Some("when-mounted"),
        "buildPaymentsSellerComplianceSalesProjectionHandlers",
    ),
];

/// Both handler sets are registered bare: this projection tells no page about
/// its writes, so the port sends no patch.
#[test]
fn the_handler_sets_publish_no_change() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let index = words(include_str!("../../../../../index.ts"));
    for (replay, _, _, builder) in MEMBERS {
        let wired = format!(
            "\"{}.{PROJECTION}\": () => {builder}(services.db),",
            replay.source
        );
        assert_eq!(index.matches(&wired).count(), 1, "{builder}");
    }
}

/// The replays are the incumbent subscriptions as Platform Operations' worker
/// graph declares them, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    let runners: Vec<&Value> = contract["runners"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(runners.len(), MEMBERS.len());
    for (s, (replay, order, ..)) in runners.into_iter().zip(MEMBERS) {
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:platform-operations.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v{}", replay.source, replay.version)
        );
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert_eq!(s["order"], json!(order));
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
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut types = replay.event_types.to_vec();
        types.sort_unstable();
        assert_eq!(handlers, types);
    }
}

/// Platform Operations declares a replay-only group over the two tables,
/// required during bootstrap, with Payments mounted only when present.
#[test]
fn the_context_declares_the_group_reset_and_tables() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let named = |list: &str| -> Vec<Value> {
        manifest[list]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(PROJECTION))
            .cloned()
            .collect()
    };
    let groups = named("projectionGroups");
    let [group] = groups.as_slice() else {
        panic!("one seller compliance sales group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!(MEMBERS.map(|(replay, ..)| replay.source))
    );
    assert_eq!(
        group["optionalSourceContextNames"],
        json!([PAYMENTS.source])
    );
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(true));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions = named("eventSubscriptions");
    assert_eq!(subscriptions.len(), MEMBERS.len());
    for (s, (replay, order, mount, _)) in subscriptions.iter().zip(MEMBERS) {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(replay.event_types));
        assert_eq!(s["order"], json!(order));
        assert_eq!(s.get("sourceContextMount").and_then(Value::as_str), mount);
        assert!(s.get("streamPrefixes").is_none());
        assert!(s.get("filterToEventTypes").is_none());
        assert_eq!(s["projectionHandlerSetNames"], json!([PROJECTION]));
    }
}
