use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const CONTRACT: &str = include_str!("../../../../../../tests/worker-graph.contract.json");
const MANIFEST: &str = include_str!("../../../../../../context.json");

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.shipment-shp_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn step(kind: &str, data: Value) -> Step {
    plan(&fact(kind, data)).unwrap()
}

/// Each statement's subject and its fact, parsed: jsonb keeps neither key
/// order nor spacing.
fn records(kind: &str, data: Value) -> Vec<(Option<String>, Value)> {
    let Step::Run(statements) = step(kind, data.clone()) else {
        panic!("{kind} {data} did not run");
    };
    statements
        .into_iter()
        .map(|s| {
            assert_eq!(s.sql, RECORD_SQL);
            assert_eq!(s.values.len(), 4);
            assert_eq!(s.values[1].as_deref(), Some("evt_1"));
            assert_eq!(s.values[3].as_deref(), Some(AT));
            let body = serde_json::from_str(s.values[2].as_deref().unwrap()).unwrap();
            (s.values[0].clone(), body)
        })
        .collect()
}

fn one(kind: &str, data: Value) -> (Option<String>, Value) {
    let mut all = records(kind, data);
    assert_eq!(all.len(), 1);
    all.remove(0)
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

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

/// The replays are the incumbent subscriptions as Pricing's worker graph
/// declares them, so a change there fails here.
#[test]
fn replays_all_three_incumbent_subscriptions_in_manifest_order() {
    let contract: Value = serde_json::from_str(CONTRACT).unwrap();
    for (replay, events, order) in [
        (ORDERING, &ORDERING_EVENT_TYPES[..], ORDERING_ORDER),
        (PAYMENTS, &PAYMENTS_EVENT_TYPES[..], PAYMENTS_ORDER),
        (FULFILLMENT, &FULFILLMENT_EVENT_TYPES[..], FULFILLMENT_ORDER),
    ] {
        let s = runner(&contract, &replay);
        assert!(replay.valid());
        assert_eq!(
            replay.lease,
            format!("projection-group:pricing.{PROJECTION}")
        );
        assert_eq!(
            replay.checkpoint,
            format!("{PROJECTION}:{}:v1", replay.source)
        );
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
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
        let mut handlers: Vec<&str> = s["handlers"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        handlers.sort_unstable();
        let mut expected = events.to_vec();
        expected.sort_unstable();
        assert_eq!(handlers, expected);
    }
    const { assert!(ORDERING_ORDER < PAYMENTS_ORDER && PAYMENTS_ORDER < FULFILLMENT_ORDER) };
}

/// Pricing declares a replay-only group over the one table, not required
/// during bootstrap and with no revision of its own, and registers the one
/// handler set on each subscription.
#[test]
fn the_context_declares_the_group_reset_and_table() {
    let manifest: Value = serde_json::from_str(MANIFEST).unwrap();
    let groups: Vec<&Value> = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    let [group] = groups.as_slice() else {
        panic!("one shipping evidence group");
    };
    assert_eq!(
        group["sourceContextNames"],
        json!([ORDERING.source, PAYMENTS.source, FULFILLMENT.source])
    );
    assert!(group.get("optionalSourceContextNames").is_none());
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(group["resetStrategy"], json!("replay-only"));
    assert_eq!(group["requiredDuringBootstrap"], json!(false));
    assert_eq!(group["ownedTables"], json!(OWNED_TABLES));
    let subscriptions: Vec<&Value> = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 3);
    for (s, replay, events) in [
        (subscriptions[0], ORDERING, &ORDERING_EVENT_TYPES[..]),
        (subscriptions[1], PAYMENTS, &PAYMENTS_EVENT_TYPES[..]),
        (subscriptions[2], FULFILLMENT, &FULFILLMENT_EVENT_TYPES[..]),
    ] {
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["eventTypes"], json!(events));
        assert!(s.get("sourceContextMount").is_none());
        assert!(s.get("streamPrefixes").is_none());
        // Each member registers only its own types from the one handler map.
        assert_eq!(s["filterToEventTypes"], json!(true));
    }
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("    const shipping = shippingEvidenceHandlers(services.db);\n")
            .count(),
        1
    );
    for source in ["ordering", "payments", "fulfillment"] {
        assert_eq!(
            index
                .matches(&format!(
                    "          \"{source}.{PROJECTION}\": () => shipping,\n"
                ))
                .count(),
            1,
            "{source}"
        );
    }
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../shipping-evidence.ts");
    assert_eq!(source, INCUMBENT.replace("<RECORD_SQL>", RECORD_SQL));
}

const INCUMBENT: &str = r##"import { createHash } from "node:crypto";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { tryMoneyToCents } from "@chase-sets/primitives/money";
import type { OrderFact, ShipmentFact } from "../../domain/net-shipping";

type Inputs = Pick<
  ChaseSetsEventPayloads,
  | "ordering.order.created"
  | "ordering.order.cancelled"
  | "payments.payment-captured"
  | "payments.payment-refunded"
  | "fulfillment.shipment.created"
  | "fulfillment.shipment.package-prepared"
  | "fulfillment.shipment.label-attached"
  | "fulfillment.shipment.label-refund-status-recorded"
  | "fulfillment.shipment.cancelled"
> & {
  "payments.payment-disputed": Readonly<{ orderIds: readonly string[] }>;
  "fulfillment.shipment.label-voided": Readonly<{ shipmentId: string }>;
};
const cents = (value?: string) => Number(tryMoneyToCents(value ?? "") ?? -1n);
const labelKey = (id: string) => createHash("sha256").update(id).digest("hex");

// Independent source checkpoints can arrive in any order. Keep only the
// membership and money needed for the join, never an event envelope.
export function shippingEvidenceHandlers(db: PgQueryable) {
  async function record(
    event: { id: string; timing: { recordedAt: string } },
    subject: string,
    fact: OrderFact | ShipmentFact,
  ) {
    await db.query(
      `<RECORD_SQL>`,
      [subject, event.id, JSON.stringify(fact), event.timing.recordedAt],
    );
  }
  return defineProjectorHandlers<Inputs>({
    "ordering.order.created": async (event) => {
      const { data } = event;
      if (!data.sellerAccountId || !data.lines?.length) return;
      await record(event, data.orderId, {
        kind: "order",
        seller: data.sellerAccountId,
        subtotal: cents(data.itemSubtotalAmount),
        buyerShipping: cents(data.shippingChargeAmount),
        lines: data.lines.length,
      });
    },
    "ordering.order.cancelled": async (event) => record(event, event.data.orderId, { kind: "excluded" }),
    "payments.payment-captured": async (event) => {
      const { data } = event;
      for (const orderId of new Set(data.orderIds)) {
        const payouts = data.sellerPayouts?.filter((p) => p.orderId === orderId);
        const payout = payouts?.[0];
        if (data.processorName !== "stripe" || !payout || payouts?.length !== 1) continue;
        await record(event, orderId, {
          kind: "payout",
          seller: payout.sellerAccountId,
          currency: data.currencyCode.toUpperCase(),
          shipping: cents(payout.sellerShippingPayoutAmount),
        });
      }
    },
    "payments.payment-refunded": async (event) => {
      const { data } = event;
      for (const orderId of data.orderIds) await record(event, orderId, { kind: "excluded" });
    },
    "payments.payment-disputed": async (event) => {
      for (const orderId of event.data.orderIds) await record(event, orderId, { kind: "excluded" });
    },
    "fulfillment.shipment.created": async (event) => {
      const { data } = event;
      const plan = data.shippingPlanSnapshot;
      await record(event, data.orderId, {
        kind: "package",
        seller: data.sellerAccountId,
        shipmentId: data.shipmentId,
        packageId: plan?.packageCount === 1 && plan.packages.length === 1 ? plan.packages[0]!.packageId : null,
        members: data.lines.map((line) => ({ lineId: line.orderLineId, quantity: line.quantity })),
      });
    },
    "fulfillment.shipment.package-prepared": async (event) =>
      record(event, event.data.shipmentId, {
        kind: "count",
        shipmentId: event.data.shipmentId,
        count: event.data.packageCount,
      }),
    "fulfillment.shipment.cancelled": async (event) =>
      record(event, event.data.shipmentId, { kind: "excluded", shipmentId: event.data.shipmentId }),
    "fulfillment.shipment.label-voided": async (event) =>
      record(event, event.data.shipmentId, {
        kind: "void",
        shipmentId: event.data.shipmentId,
        version: event.streamVersion,
      }),
    "fulfillment.shipment.label-attached": async (event) => {
      const { data } = event;
      const shipmentId = data.shipmentId;
      const label = data.postageProviderLabelId?.trim();
      if (!label || data.postageProviderMode !== "production" || !data.postageAmountCents || !data.postageCurrency)
        return record(event, shipmentId, { kind: "excluded", shipmentId });
      await record(event, shipmentId, {
        kind: "label",
        version: event.streamVersion,
        shipmentId,
        label: labelKey(label),
        cents: data.postageAmountCents,
        currency: data.postageCurrency.toUpperCase(),
      });
    },
    "fulfillment.shipment.label-refund-status-recorded": async (event) => {
      const { data } = event;
      const shipmentId = data.shipmentId;
      const label = data.postageProviderLabelId?.trim();
      if (!label || !["refunded", "rejected"].includes(data.refundStatus))
        return record(event, shipmentId, { kind: "excluded", shipmentId });
      await record(event, shipmentId, {
        kind: "refund",
        shipmentId,
        label: labelKey(label),
        refunded: data.refundStatus === "refunded",
      });
    },
  });
}
"##;

/// `tryMoneyToCents` as the incumbent reads it, byte for byte.
#[test]
fn the_money_reader_is_the_incumbent_text() {
    let source = include_str!("../../../../../../../../contracts/primitives/money.ts");
    assert_eq!(source.matches(MONEY_PATTERN).count(), 1);
    let start = source.find("function parseMoneyCents").unwrap();
    let end = source.find("function toIntegerBigInt").unwrap();
    assert_eq!(&source[start..end], MONEY);
    assert_eq!(
        source.matches(TRY_MONEY).count(),
        1,
        "tryMoneyToCents reads with no options"
    );
    assert!(source.contains("export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;\n"));
}

const MONEY_PATTERN: &str = r"const MONEY_DECIMAL_PATTERN = /^\d+(?:\.\d{1,2})?$/;";
const TRY_MONEY: &str = "export function tryMoneyToCents(value: string): bigint | null {\n  return parseMoneyCents(value);\n}\n";
const MONEY: &str = r##"function parseMoneyCents(value: string, options: ParseMoneyOptions = {}): bigint | null {
  const text = value.trim();
  const pattern = options.allowNegative ? SIGNED_MONEY_DECIMAL_PATTERN : MONEY_DECIMAL_PATTERN;
  if (!pattern.test(text)) {
    return null;
  }

  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;
  const [wholePart = "0", fractionalPart = ""] = unsigned.split(".");
  const wholeCents = BigInt(wholePart) * 100n;
  const fractionalCents = BigInt(fractionalPart.padEnd(2, "0"));
  const cents = wholeCents + fractionalCents;
  if (cents > (options.maxCents ?? MONEY_AMOUNT_MAX_CENTS)) {
    return null;
  }

  if (negative && cents > 0n) {
    return -cents;
  }
  return cents;
}

"##;

/// Vectors from Node 24 running the incumbent's `parseMoneyCents`.
#[test]
fn money_reads_as_the_incumbent() {
    for (text, expected) in [
        ("12.34", 1234),
        (" 5 ", 500),
        ("5.", -1),
        (".5", -1),
        ("1.234", -1),
        ("9999999999.99", 999_999_999_999),
        ("10000000000.00", -1),
        ("0001.5", 150),
        ("-1", -1),
        ("1e3", -1),
        ("", -1),
        ("\u{feff}7\n", 700),
        ("\u{661}", -1),
        ("00000000000000000000001", 100),
        ("3.1", 310),
        ("7\n", 700),
    ] {
        assert_eq!(money_cents(text).unwrap_or(-1), expected, "{text:?}");
    }
}

#[test]
fn an_order_records_its_seller_money_and_line_count() {
    let order = json!({
        "orderId": "ord_1",
        "sellerAccountId": "acc_s",
        "itemSubtotalAmount": "12.30",
        "shippingChargeAmount": " 4.5 ",
        "lines": [{}, {}, 3],
    });
    assert_eq!(
        one(ORDER_CREATED, order.clone()),
        (
            s("ord_1"),
            json!({ "kind": "order", "seller": "acc_s", "subtotal": 1230, "buyerShipping": 450, "lines": 3 })
        )
    );
    let mut bad = order.clone();
    bad["itemSubtotalAmount"] = json!("$1");
    bad["shippingChargeAmount"] = json!(null);
    bad.as_object_mut().unwrap().remove("orderId");
    assert_eq!(
        one(ORDER_CREATED, bad),
        (
            None,
            json!({ "kind": "order", "seller": "acc_s", "subtotal": -1, "buyerShipping": -1, "lines": 3 })
        )
    );
    for (field, value) in [
        ("sellerAccountId", json!("")),
        ("sellerAccountId", json!(null)),
        ("sellerAccountId", json!(0)),
        ("sellerAccountId", json!(false)),
        ("lines", json!([])),
        ("lines", json!(null)),
        ("lines", json!(5)),
        ("lines", json!(true)),
        ("lines", json!("")),
        ("lines", json!({})),
        ("lines", json!({ "length": 0 })),
    ] {
        let mut skipped = order.clone();
        skipped[field] = value.clone();
        assert_eq!(
            step(ORDER_CREATED, skipped),
            Step::Run(vec![]),
            "{field} {value}"
        );
    }
    let mut no_lines = order.clone();
    no_lines.as_object_mut().unwrap().remove("lines");
    assert_eq!(step(ORDER_CREATED, no_lines), Step::Run(vec![]));
    // A falsy seller skips before the lines are read.
    let mut both = order.clone();
    both["sellerAccountId"] = json!("");
    both["lines"] = json!("abc");
    assert_eq!(step(ORDER_CREATED, both), Step::Run(vec![]));
    // Any truthy seller is recorded as it is, and `lines.length` is whatever
    // the value has: a string's UTF-16 length or an object's own member.
    for (field, value, recorded) in [
        ("sellerAccountId", json!(7), ("seller", json!(7))),
        ("sellerAccountId", json!(["a"]), ("seller", json!(["a"]))),
        ("lines", json!("abc"), ("lines", json!(3))),
        ("lines", json!("\u{1f600}"), ("lines", json!(2))),
        ("lines", json!({ "length": 2 }), ("lines", json!(2))),
        ("lines", json!({ "length": "x" }), ("lines", json!("x"))),
    ] {
        let mut changed = order.clone();
        changed[field] = value.clone();
        let mut expected = json!({ "kind": "order", "seller": "acc_s", "subtotal": 1230, "buyerShipping": 450, "lines": 3 });
        expected[recorded.0] = recorded.1;
        assert_eq!(
            one(ORDER_CREATED, changed),
            (s("ord_1"), expected),
            "{field} {value}"
        );
    }
    for (field, value, halt) in [
        (
            "itemSubtotalAmount",
            json!(12),
            Step::Throw("itemSubtotalAmount"),
        ),
        (
            "shippingChargeAmount",
            json!(["1"]),
            Step::Throw("shippingChargeAmount"),
        ),
    ] {
        let mut changed = order.clone();
        changed[field] = value.clone();
        assert_eq!(step(ORDER_CREATED, changed), halt, "{field} {value}");
    }
    // The fact is built before its subject is bound.
    let mut first = order.clone();
    first["orderId"] = json!({});
    first["itemSubtotalAmount"] = json!(1);
    assert_eq!(
        step(ORDER_CREATED, first),
        Step::Throw("itemSubtotalAmount")
    );
    assert_eq!(
        one(ORDER_CANCELLED, json!({ "orderId": 12 })),
        (s("12"), json!({ "kind": "excluded" }))
    );
    // node-postgres binds an array subject as its array literal and an object
    // as its JSON text.
    for (subject, bound) in [
        (json!(["ord_1"]), r#"{"ord_1"}"#),
        (
            json!(["a\"b\\", null, 1.50, true, ["c"], { "k": 1 }]),
            r#"{"a\"b\\",NULL,"1.5","true",{"c"},"{\"k\":1}"}"#,
        ),
        (json!([]), "{}"),
        (json!({ "b": 1, "aa": "x" }), r#"{"b":1,"aa":"x"}"#),
        // JSON.stringify writes array-index keys first, ascending.
        (
            json!({ "b": 1, "10": 2, "01": 0, "2": { "z": 1, "0": 3 } }),
            r#"{"2":{"0":3,"z":1},"10":2,"b":1,"01":0}"#,
        ),
    ] {
        assert_eq!(
            one(ORDER_CANCELLED, json!({ "orderId": subject }))
                .0
                .as_deref(),
            Some(bound),
            "{subject}"
        );
    }
}

#[test]
fn a_capture_records_each_order_with_one_stripe_payout() {
    let capture = json!({
        "orderIds": ["ord_1", "ord_2", "ord_1", "ord_3"],
        "processorName": "stripe",
        "currencyCode": "usd",
        "sellerPayouts": [
            { "orderId": "ord_1", "sellerAccountId": "acc_1", "sellerShippingPayoutAmount": "3.99" },
            { "orderId": "ord_2", "sellerAccountId": "acc_2" },
            { "orderId": "ord_3" },
            { "orderId": "ord_3" },
            "ord_2",
            [],
        ],
    });
    assert_eq!(
        records(PAYMENT_CAPTURED, capture.clone()),
        vec![
            (
                s("ord_1"),
                json!({ "kind": "payout", "seller": "acc_1", "currency": "USD", "shipping": 399 })
            ),
            (
                s("ord_2"),
                json!({ "kind": "payout", "seller": "acc_2", "currency": "USD", "shipping": -1 })
            ),
        ]
    );
    let mut other = capture.clone();
    other["processorName"] = json!("Stripe");
    assert_eq!(step(PAYMENT_CAPTURED, other), Step::Run(vec![]));
    for ids in [json!(null), json!([])] {
        let mut none = capture.clone();
        none["orderIds"] = ids;
        // No order: the payouts and currency are never read.
        none["sellerPayouts"] = json!(5);
        none["currencyCode"] = json!(5);
        assert_eq!(step(PAYMENT_CAPTURED, none), Step::Run(vec![]));
    }
    let mut absent = capture.clone();
    absent.as_object_mut().unwrap().remove("sellerPayouts");
    assert_eq!(step(PAYMENT_CAPTURED, absent), Step::Run(vec![]));
    // `new Set` iterates a string's code points and keeps any value once by
    // SameValueZero; a payout's `orderId` matches by `===`.
    let set = json!({
        "orderIds": "a\u{1f600}a",
        "processorName": "stripe",
        "currencyCode": "usd",
        "sellerPayouts": [
            { "orderId": "a", "sellerAccountId": 1 },
            { "orderId": "\u{1f600}", "sellerAccountId": 2 },
        ],
    });
    assert_eq!(
        records(PAYMENT_CAPTURED, set),
        vec![
            (
                s("a"),
                json!({ "kind": "payout", "seller": 1, "currency": "USD", "shipping": -1 })
            ),
            (
                s("\u{1f600}"),
                json!({ "kind": "payout", "seller": 2, "currency": "USD", "shipping": -1 })
            ),
        ]
    );
    let mixed = json!({
        "orderIds": [2, 2.0, null, null, true, "2", [], {}],
        "processorName": "stripe",
        "currencyCode": "usd",
        "sellerPayouts": [
            { "orderId": 2.0, "sellerAccountId": "n" },
            { "orderId": null, "sellerAccountId": "z" },
            { "orderId": true, "sellerAccountId": "t" },
            { "orderId": "2", "sellerAccountId": "s" },
            { "orderId": [], "sellerAccountId": "a" },
            { "orderId": {}, "sellerAccountId": "o" },
        ],
    });
    let payout = |seller: &str| json!({ "kind": "payout", "seller": seller, "currency": "USD", "shipping": -1 });
    assert_eq!(
        records(PAYMENT_CAPTURED, mixed),
        vec![
            (s("2"), payout("n")),
            (None, payout("z")),
            (s("true"), payout("t")),
            (s("2"), payout("s")),
        ]
    );
    for (field, value, halt) in [
        ("orderIds", json!({}), Step::Throw("orderIds")),
        ("orderIds", json!(3), Step::Throw("orderIds")),
        (
            "sellerPayouts",
            json!({ "orderId": "ord_1" }),
            Step::Throw("sellerPayouts"),
        ),
        ("sellerPayouts", json!([null]), Step::Throw("sellerPayouts")),
        ("currencyCode", json!(null), Step::Throw("currencyCode")),
        ("currencyCode", json!(840), Step::Throw("currencyCode")),
        (
            "currencyCode",
            json!("\u{fb00}"),
            Step::Stall("currencyCode"),
        ),
    ] {
        let mut changed = capture.clone();
        changed[field] = value.clone();
        assert_eq!(step(PAYMENT_CAPTURED, changed), halt, "{field} {value}");
    }
    let mut money = capture.clone();
    money["sellerPayouts"][0]["sellerShippingPayoutAmount"] = json!(3.99);
    assert_eq!(
        step(PAYMENT_CAPTURED, money),
        Step::Throw("sellerShippingPayoutAmount")
    );
}

#[test]
fn refunds_and_disputes_exclude_every_listed_order() {
    for kind in [PAYMENT_REFUNDED, PAYMENT_DISPUTED] {
        assert_eq!(
            records(kind, json!({ "orderIds": ["ord_1", "ord_1", 7, null] })),
            vec![
                (s("ord_1"), json!({ "kind": "excluded" })),
                (s("ord_1"), json!({ "kind": "excluded" })),
                (s("7"), json!({ "kind": "excluded" })),
                (None, json!({ "kind": "excluded" })),
            ]
        );
        assert_eq!(step(kind, json!({ "orderIds": [] })), Step::Run(vec![]));
        // `for...of` a string: one fact per code point, repeats included.
        assert_eq!(
            records(kind, json!({ "orderIds": "ab\u{1f600}b" })),
            ["a", "b", "\u{1f600}", "b"]
                .map(|id| (s(id), json!({ "kind": "excluded" })))
                .to_vec()
        );
        assert_eq!(step(kind, json!({ "orderIds": "" })), Step::Run(vec![]));
        assert_eq!(
            records(kind, json!({ "orderIds": [["ord_2", null], { "a": 1 }] })),
            vec![
                (s(r#"{"ord_2",NULL}"#), json!({ "kind": "excluded" })),
                (s(r#"{"a":1}"#), json!({ "kind": "excluded" })),
            ]
        );
        for ids in [json!(null), json!(1), json!(true), json!({})] {
            assert_eq!(
                step(kind, json!({ "orderIds": ids })),
                Step::Throw("orderIds"),
                "{kind}"
            );
        }
        assert_eq!(step(kind, json!({})), Step::Throw("orderIds"));
    }
}

#[test]
fn a_shipment_records_its_package_and_members() {
    let shipment = json!({
        "orderId": "ord_1",
        "sellerAccountId": "acc_s",
        "shipmentId": "shp_1",
        "shippingPlanSnapshot": { "packageCount": 1, "packages": [{ "packageId": "pkg_1" }] },
        "lines": [{ "orderLineId": "l1", "quantity": 2, "extra": true }, { "orderLineId": "l2" }, 4, []],
    });
    assert_eq!(
        one(SHIPMENT_CREATED, shipment.clone()),
        (
            s("ord_1"),
            json!({
                "kind": "package",
                "seller": "acc_s",
                "shipmentId": "shp_1",
                "packageId": "pkg_1",
                "members": [{ "lineId": "l1", "quantity": 2 }, { "lineId": "l2" }, {}, {}],
            })
        )
    );
    let package = |plan: Value| {
        let mut changed = shipment.clone();
        changed["shippingPlanSnapshot"] = plan;
        changed["lines"] = json!([]);
        step(SHIPMENT_CREATED, changed)
    };
    let id = |plan: Value| {
        let mut changed = shipment.clone();
        changed["shippingPlanSnapshot"] = plan;
        changed["lines"] = json!([]);
        one(SHIPMENT_CREATED, changed).1.get("packageId").cloned()
    };
    assert_eq!(id(json!(null)), Some(json!(null)));
    assert_eq!(id(json!([])), Some(json!(null)));
    assert_eq!(
        id(json!({ "packageCount": 2, "packages": [{ "packageId": "p" }] })),
        Some(json!(null))
    );
    assert_eq!(
        id(json!({ "packageCount": "1", "packages": [{ "packageId": "p" }] })),
        Some(json!(null))
    );
    assert_eq!(
        id(json!({ "packageCount": 1.0, "packages": [{ "packageId": 5 }] })),
        Some(json!(5))
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": [{}, {}] })),
        Some(json!(null))
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": 1 })),
        Some(json!(null))
    );
    assert_eq!(id(json!({ "packageCount": 1, "packages": [{}] })), None);
    assert_eq!(id(json!({ "packageCount": 1, "packages": ["p"] })), None);
    // A one-unit string's `[0]` is itself, with no `packageId`; other
    // lengths are not one.
    assert_eq!(id(json!({ "packageCount": 1, "packages": "p" })), None);
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": "\u{1f600}" })),
        Some(json!(null))
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": "" })),
        Some(json!(null))
    );
    // An object's own `length` and `0` members.
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": { "length": 1, "0": { "packageId": "o" } } })),
        Some(json!("o"))
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": { "length": 1, "0": 3 } })),
        None
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": { "length": "1", "0": {} } })),
        Some(json!(null))
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": {} })),
        Some(json!(null))
    );
    assert_eq!(
        id(json!({ "packageCount": 1, "packages": [{ "packageId": null }] })),
        Some(json!(null))
    );
    assert_eq!(
        package(json!({ "packageCount": 1 })),
        Step::Throw("packages")
    );
    assert_eq!(
        package(json!({ "packageCount": 1, "packages": [null] })),
        Step::Throw("packages")
    );
    assert_eq!(
        package(json!({ "packageCount": 1, "packages": { "length": 1 } })),
        Step::Throw("packages")
    );
    assert_eq!(
        package(json!({ "packageCount": 1, "packages": { "length": 1, "0": null } })),
        Step::Throw("packages")
    );
    for (lines, halt) in [
        (json!(null), Step::Throw("lines")),
        (json!("l1"), Step::Throw("lines")),
        (json!({}), Step::Throw("lines")),
        (json!([{}, null]), Step::Throw("lines")),
    ] {
        let mut changed = shipment.clone();
        changed["lines"] = lines;
        assert_eq!(step(SHIPMENT_CREATED, changed), halt);
    }
    let mut missing = shipment.clone();
    for key in ["lines", "sellerAccountId", "shipmentId"] {
        missing.as_object_mut().unwrap().remove(key);
    }
    assert_eq!(
        step(SHIPMENT_CREATED, missing.clone()),
        Step::Throw("lines")
    );
    missing["lines"] = json!([]);
    assert_eq!(
        one(SHIPMENT_CREATED, missing),
        (
            s("ord_1"),
            json!({ "kind": "package", "packageId": "pkg_1", "members": [] })
        )
    );
}

#[test]
fn shipment_facts_record_against_the_shipment() {
    assert_eq!(
        one(
            PACKAGE_PREPARED,
            json!({ "shipmentId": "shp_1", "packageCount": 2 })
        ),
        (
            s("shp_1"),
            json!({ "kind": "count", "shipmentId": "shp_1", "count": 2 })
        )
    );
    assert_eq!(
        one(PACKAGE_PREPARED, json!({ "shipmentId": "shp_1" })),
        (
            s("shp_1"),
            json!({ "kind": "count", "shipmentId": "shp_1" })
        )
    );
    assert_eq!(
        one(SHIPMENT_CANCELLED, json!({ "shipmentId": "shp_1" })),
        (
            s("shp_1"),
            json!({ "kind": "excluded", "shipmentId": "shp_1" })
        )
    );
    assert_eq!(
        one(SHIPMENT_CANCELLED, json!({})),
        (None, json!({ "kind": "excluded" }))
    );
    assert_eq!(
        one(LABEL_VOIDED, json!({ "shipmentId": "shp_1" })),
        (
            s("shp_1"),
            json!({ "kind": "void", "shipmentId": "shp_1", "version": 4 })
        )
    );
    let mut far = fact(LABEL_VOIDED, json!({ "shipmentId": "shp_1" }));
    far.version = 1 << 53;
    assert_eq!(plan(&far), Some(Step::Stall("streamVersion")));
    assert_eq!(
        one(SHIPMENT_CANCELLED, json!({ "shipmentId": ["shp_1"] })),
        (
            s(r#"{"shp_1"}"#),
            json!({ "kind": "excluded", "shipmentId": ["shp_1"] })
        )
    );
}

#[test]
fn a_production_label_records_its_hashed_key_and_postage() {
    // Vectors from Node's `createHash("sha256").update(id).digest("hex")`.
    assert_eq!(
        label_key("lbl_1"),
        "dc6d4e544ddb29ae8ed7d238fd37d1b12d852efcfa8a30e002b4e557ff9a99a7"
    );
    assert_eq!(
        label_key("rp_\u{e9} 1"),
        "dae6fe59024f895b082356a763f321a8526f0ddb89181fc8f8493d1a1c68d9a6"
    );
    let label = json!({
        "shipmentId": "shp_1",
        "postageProviderLabelId": " \u{feff}lbl_1\n",
        "postageProviderMode": "production",
        "postageAmountCents": 612,
        "postageCurrency": "usd",
    });
    assert_eq!(
        one(LABEL_ATTACHED, label.clone()),
        (
            s("shp_1"),
            json!({
                "kind": "label",
                "version": 4,
                "shipmentId": "shp_1",
                "label": label_key("lbl_1"),
                "cents": 612,
                "currency": "USD",
            })
        )
    );
    let excluded = (
        s("shp_1"),
        json!({ "kind": "excluded", "shipmentId": "shp_1" }),
    );
    for (field, value) in [
        ("postageProviderLabelId", json!("  ")),
        ("postageProviderLabelId", json!(null)),
        ("postageProviderMode", json!("test")),
        ("postageAmountCents", json!(0)),
        ("postageAmountCents", json!("")),
        ("postageCurrency", json!("")),
        ("postageCurrency", json!(null)),
    ] {
        let mut changed = label.clone();
        changed[field] = value.clone();
        assert_eq!(one(LABEL_ATTACHED, changed), excluded, "{field} {value}");
    }
    let mut odd = label.clone();
    odd["postageAmountCents"] = json!("6.12");
    assert_eq!(one(LABEL_ATTACHED, odd).1["cents"], json!("6.12"));
    for (field, value, halt) in [
        (
            "postageProviderLabelId",
            json!(7),
            Step::Throw("postageProviderLabelId"),
        ),
        (
            "postageProviderLabelId",
            json!({}),
            Step::Throw("postageProviderLabelId"),
        ),
        (
            "postageCurrency",
            json!(true),
            Step::Throw("postageCurrency"),
        ),
        (
            "postageCurrency",
            json!("\u{df}"),
            Step::Stall("postageCurrency"),
        ),
    ] {
        let mut changed = label.clone();
        changed[field] = value.clone();
        assert_eq!(step(LABEL_ATTACHED, changed), halt, "{field} {value}");
    }
    // A label that is not text throws even when the fact would be excluded.
    assert_eq!(
        step(
            LABEL_ATTACHED,
            json!({ "shipmentId": "shp_1", "postageProviderLabelId": 1 })
        ),
        Step::Throw("postageProviderLabelId")
    );
}

#[test]
fn a_settled_label_refund_records_whether_it_was_refunded() {
    let refund = |status: Value| json!({ "shipmentId": "shp_1", "postageProviderLabelId": "lbl_1", "refundStatus": status });
    for (status, refunded) in [("refunded", true), ("rejected", false)] {
        assert_eq!(
            one(LABEL_REFUND, refund(json!(status))),
            (
                s("shp_1"),
                json!({ "kind": "refund", "shipmentId": "shp_1", "label": label_key("lbl_1"), "refunded": refunded })
            )
        );
    }
    for status in [
        json!("submitted"),
        json!("Refunded"),
        json!(null),
        json!(["refunded"]),
    ] {
        assert_eq!(
            one(LABEL_REFUND, refund(status)),
            (
                s("shp_1"),
                json!({ "kind": "excluded", "shipmentId": "shp_1" })
            )
        );
    }
    assert_eq!(
        step(
            LABEL_REFUND,
            json!({ "shipmentId": "shp_1", "postageProviderLabelId": [] })
        ),
        Step::Throw("postageProviderLabelId")
    );
}

#[test]
fn a_non_object_payload_stalls() {
    for payload in [json!(null), json!("ord_1"), json!(3), json!([])] {
        for kind in [ORDER_CREATED, PAYMENT_CAPTURED, LABEL_ATTACHED] {
            assert_eq!(step(kind, payload.clone()), Step::Stall("payload"));
        }
    }
}

#[test]
fn other_types_pass_by() {
    assert_eq!(
        plan(&fact(
            "ordering.order.ready-for-fulfillment-recorded",
            json!({})
        )),
        None
    );
    assert_eq!(
        plan(&fact("fulfillment.shipment.delivered", json!({}))),
        None
    );
}
