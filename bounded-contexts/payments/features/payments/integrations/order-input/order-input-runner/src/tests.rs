use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.order-ord_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn step(kind: &str, data: Value) -> Step {
    plan(&fact(kind, data)).unwrap().unwrap()
}

/// The fewest members a creation carries: no destination, lines or optional
/// amounts.
fn order(extra: Value) -> Value {
    let mut data = json!({
        "orderId": "ord_1",
        "sourceType": "cart",
        "sourceReferenceId": "crt_1",
        "buyerAccountId": "buy_1",
        "sellerAccountId": "sel_1",
        "totalAmount": "12.34",
        "commercialTermsSnapshot": {
            "marketplaceSalesFeeAmount": "1.10",
            "sellerNetAmount": "9.90",
            "termsScheduleId": "sch_1",
            "termsAgreementId": null,
            "termsResolvedAt": "2026-11-01T00:00:00.000Z"
        }
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

/// The commercial terms of `order` with these members replaced.
fn terms(extra: Value) -> Value {
    let mut data = order(json!({}));
    for (key, value) in extra.as_object().unwrap() {
        data["commercialTermsSnapshot"][key] = value.clone();
    }
    data
}

fn values(data: Value) -> Vec<Option<String>> {
    match step(CREATED, data) {
        Step::Run(statement) => {
            assert_eq!(statement.sql, UPSERT);
            assert_eq!(statement.values.len(), 28);
            statement.values
        }
        other => panic!("{other:?}"),
    }
}

/// A jsonb bind parsed, for comparing without key order.
fn parsed(value: &Option<String>) -> Value {
    serde_json::from_str(value.as_deref().unwrap()).unwrap()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:ordering:v3"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:payments.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Payments' worker graph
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
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Payments declares a replay-only group over the one table, required during
/// bootstrap with no revision of its own, and registers the projection's own
/// handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(
        subscriptions[0]["projectionHandlerSetNames"],
        json!([PROJECTION])
    );
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"ordering.payments-order-input-projection\": () => buildPaymentsOrderInputProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handlers and address helper, byte for byte: each
/// statement, its binds and the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../order-input-projection.ts");
    let start = source.find("function paymentEntryAddressSnapshot").unwrap();
    let end = source.rfind("\n}\n").unwrap();
    assert_eq!(
        &source[start..end],
        format!(
            "function paymentEntryAddressSnapshot(address: AddressSnapshot | null | undefined) {{\n  if (!address) {{\n    return null;\n  }}\n\n  return {{\n    name: address.name,\n    line1: address.line1,\n    ...(address.line2 ? {{ line2: address.line2 }} : {{}}),\n    city: address.city,\n    state: address.state,\n    postalCode: address.postalCode,\n    country: address.country,\n    ...(address.email ? {{ email: address.email }} : {{}}),\n  }};\n}}\n\nexport function buildPaymentsOrderInputProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{\n  return {{\n    \"ordering.order.created\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        sourceType: string;\n        sourceReferenceId: string | null;\n        buyerAccountId: string;\n        sellerAccountId: string;\n        shippingDestinationSnapshot?: AddressSnapshot | null;\n        lines?: readonly Readonly<{{\n          lineId: string;\n          itemTitle: string;\n          listingEvidenceSnapshot?: unknown;\n        }}>[];\n        salesTaxAmount?: string;\n        totalAmount: string;\n        shippingAllowanceAmount?: string;\n        shippingOverageAmount?: string;\n        protectionAmount?: string;\n        protectionAllowanceAmount?: string;\n        protectionOverageAmount?: string;\n        commercialTermsSnapshot: {{\n          marketplaceSalesFeeAmount: string;\n          marketplaceSalesFeeLines?: readonly unknown[];\n          sellerNetAmount: string;\n          sellerItemNetAmount?: string;\n          shippingAllowanceAmount?: string;\n          sellerShippingPayoutAmount?: string;\n          protectionAmount?: string;\n          protectionAllowanceAmount?: string;\n          protectionOverageAmount?: string;\n          sellerPayoutAmount?: string;\n          shippingAllowancePercentageBps?: number;\n          termsScheduleId: string | null;\n          termsAgreementId: string | null;\n          termsResolvedAt: string;\n        }};\n        authenticityPlanSnapshot?: {{ feeAmount: string }} | null;\n      }};\n\n      await db.query(\n        `{UPSERT}`,\n        [\n          data.orderId,\n          data.sourceType,\n          data.sourceReferenceId,\n          data.buyerAccountId,\n          data.shippingDestinationSnapshot?.email?.trim() || null,\n          data.sellerAccountId,\n          data.salesTaxAmount ?? \"0.00\",\n          data.totalAmount,\n          data.commercialTermsSnapshot.marketplaceSalesFeeAmount,\n          JSON.stringify(data.commercialTermsSnapshot.marketplaceSalesFeeLines ?? []),\n          data.authenticityPlanSnapshot?.feeAmount ?? \"0.00\",\n          // Marketplace Checkout Fee is payment-level; order inputs stay explicit at zero.\n          \"0.00\",\n          data.commercialTermsSnapshot.sellerNetAmount,\n          data.commercialTermsSnapshot.sellerItemNetAmount ?? data.commercialTermsSnapshot.sellerNetAmount,\n          data.commercialTermsSnapshot.shippingAllowanceAmount ?? data.shippingAllowanceAmount ?? \"0.00\",\n          data.shippingOverageAmount ?? \"0.00\",\n          data.commercialTermsSnapshot.sellerShippingPayoutAmount ??\n            data.commercialTermsSnapshot.shippingAllowanceAmount ??\n            data.shippingAllowanceAmount ??\n            \"0.00\",\n          data.protectionAmount ?? data.commercialTermsSnapshot.protectionAmount ?? \"0.00\",\n          data.protectionAllowanceAmount ?? data.commercialTermsSnapshot.protectionAllowanceAmount ?? \"0.00\",\n          data.protectionOverageAmount ?? data.commercialTermsSnapshot.protectionOverageAmount ?? \"0.00\",\n          normalizeMoneyAmount(\n            data.commercialTermsSnapshot.sellerPayoutAmount ??\n              sumMoneyAmounts([\n                data.commercialTermsSnapshot.sellerNetAmount,\n                data.commercialTermsSnapshot.sellerShippingPayoutAmount ??\n                  data.commercialTermsSnapshot.shippingAllowanceAmount ??\n                  data.shippingAllowanceAmount ??\n                  \"0.00\",\n              ]),\n          ),\n          data.commercialTermsSnapshot.shippingAllowancePercentageBps ?? 500,\n          data.commercialTermsSnapshot.termsScheduleId,\n          data.commercialTermsSnapshot.termsAgreementId,\n          data.commercialTermsSnapshot.termsResolvedAt,\n          event.timing.recordedAt,\n          data.shippingDestinationSnapshot\n            ? JSON.stringify(paymentEntryAddressSnapshot(data.shippingDestinationSnapshot))\n            : null,\n          JSON.stringify(\n            (data.lines ?? []).flatMap((line) =>\n              line.listingEvidenceSnapshot\n                ? [\n                    {{\n                      lineId: line.lineId,\n                      itemTitle: line.itemTitle,\n                      listingEvidenceSnapshot: line.listingEvidenceSnapshot,\n                    }},\n                  ]\n                : [],\n            ),\n          ),\n        ],\n      );\n    }},\n    \"ordering.order.pending-payment-recorded\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        pendingPaymentAt: string;\n        paymentDeadlineAt: string;\n        paymentDeadlinePolicy: string;\n      }};\n\n      await db.query(\n        `{PENDING_SQL}`,\n        [data.orderId, data.pendingPaymentAt, data.paymentDeadlineAt, data.paymentDeadlinePolicy],\n      );\n    }},\n    \"ordering.order.cancelled\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        cancelledAt: string;\n      }};\n\n      await db.query(\n        `{CANCEL}`,\n        [data.orderId, data.cancelledAt],\n      );\n    }},\n    \"ordering.order.ready-for-fulfillment-recorded\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        readyForFulfillmentAt: string;\n      }};\n\n      await db.query(\n        `{READY_SQL}`,\n        [data.orderId, data.readyForFulfillmentAt],\n      );\n    }},\n  }};"
        )
    );
    // The money helpers it calls, as ported here.
    let money = include_str!("../../../../../../../../contracts/primitives/money.ts");
    for line in [
        "export const MONEY_AMOUNT_MAX_CENTS = 999_999_999_999n;\n",
        "const MONEY_DECIMAL_PATTERN = /^\\d+(?:\\.\\d{1,2})?$/;\n",
        "  const text = value.trim();\n",
        "  const fractionalCents = BigInt(fractionalPart.padEnd(2, \"0\"));\n",
        "  if (cents > (options.maxCents ?? MONEY_AMOUNT_MAX_CENTS)) {\n",
        "export function normalizeMoneyAmount(value: string): MoneyAmount {\n  return centsToMoneyAmount(moneyToCents(value));\n}\n",
        "export function sumMoneyAmounts(amounts: readonly string[]): MoneyAmount {\n  return centsToMoneyAmount(amounts.reduce((sum, amount) => sum + moneyToCents(amount), 0n));\n}\n",
        "  return `${sign}${absolute / 100n}.${(absolute % 100n).toString().padStart(2, \"0\")}`;\n",
    ] {
        assert_eq!(money.matches(line).count(), 1, "{line}");
    }
    assert_eq!(MONEY_AMOUNT_MAX_CENTS, 999_999_999_999);
}

#[test]
fn a_creation_upserts_every_column_in_bind_order() {
    let data = order(json!({
        "salesTaxAmount": "0.80",
        "shippingAllowanceAmount": "4.00",
        "shippingOverageAmount": "1.25",
        "protectionAmount": "2.00",
        "authenticityPlanSnapshot": { "feeAmount": "3.50" },
        "shippingDestinationSnapshot": {
            "name": "Ada", "line1": "1 Main", "line2": "", "city": "Austin", "state": "TX",
            "postalCode": "78701", "country": "US", "email": " Ada@Example.com\u{a0}", "phone": "x"
        },
        "lines": [
            { "lineId": "l1", "itemTitle": "Card", "listingEvidenceSnapshot": { "photos": [1.50] }, "quantity": 2 },
            { "lineId": "l2", "itemTitle": "Plain" },
            { "lineId": "l3", "listingEvidenceSnapshot": "slab", "itemTitle": null }
        ],
        "commercialTermsSnapshot": {
            "marketplaceSalesFeeAmount": "1.10",
            "marketplaceSalesFeeLines": [{ "lineId": "l1", "bps": 1000 }],
            "sellerNetAmount": "9.90",
            "sellerItemNetAmount": "8.90",
            "sellerShippingPayoutAmount": "3.00",
            "protectionAmount": "9.99",
            "protectionAllowanceAmount": "0.50",
            "sellerPayoutAmount": " 012.9 ",
            "shippingAllowancePercentageBps": 750,
            "termsScheduleId": "sch_1",
            "termsAgreementId": "agr_1",
            "termsResolvedAt": "2026-11-01T00:00:00.000Z"
        }
    }));
    let v = values(data);
    assert_eq!(
        v[..9],
        [
            s("ord_1"),
            s("cart"),
            s("crt_1"),
            s("buy_1"),
            s("Ada@Example.com"),
            s("sel_1"),
            s("0.80"),
            s("12.34"),
            s("1.10")
        ]
    );
    assert_eq!(parsed(&v[9]), json!([{ "lineId": "l1", "bps": 1000 }]));
    assert_eq!(
        v[10..26],
        [
            s("3.50"),
            s("0.00"),
            s("9.90"),
            s("8.90"),
            // The snapshot's own allowance is absent, so the order's applies.
            s("4.00"),
            s("1.25"),
            s("3.00"),
            // The order's protection amount comes before the snapshot's.
            s("2.00"),
            s("0.50"),
            s("0.00"),
            // A seller payout amount is normalized as given.
            s("12.90"),
            s("750"),
            s("sch_1"),
            s("agr_1"),
            s("2026-11-01T00:00:00.000Z"),
            s(AT)
        ]
    );
    assert_eq!(
        parsed(&v[26]),
        json!({ "name": "Ada", "line1": "1 Main", "city": "Austin", "state": "TX",
                "postalCode": "78701", "country": "US", "email": " Ada@Example.com\u{a0}" })
    );
    assert_eq!(
        parsed(&v[27]),
        json!([
            { "lineId": "l1", "itemTitle": "Card", "listingEvidenceSnapshot": { "photos": [1.5] } },
            { "lineId": "l3", "itemTitle": null, "listingEvidenceSnapshot": "slab" }
        ])
    );
    // Numbers render as JavaScript renders the parsed doubles.
    assert!(v[27].as_deref().unwrap().contains("[1.5]"));
}

#[test]
fn a_bare_creation_takes_the_incumbent_defaults() {
    let v = values(order(json!({})));
    assert_eq!(
        v,
        vec![
            s("ord_1"),
            s("cart"),
            s("crt_1"),
            s("buy_1"),
            None,
            s("sel_1"),
            s("0.00"),
            s("12.34"),
            s("1.10"),
            s("[]"),
            s("0.00"),
            s("0.00"),
            s("9.90"),
            // The item net falls back to the seller net.
            s("9.90"),
            s("0.00"),
            s("0.00"),
            s("0.00"),
            s("0.00"),
            s("0.00"),
            s("0.00"),
            // The sum of the seller net and no shipping payout.
            s("9.90"),
            s("500"),
            s("sch_1"),
            None,
            s("2026-11-01T00:00:00.000Z"),
            s(AT),
            None,
            s("[]"),
        ]
    );
    // Null members are nullish too, and the fallbacks chain in order.
    let v = values(order(json!({
        "salesTaxAmount": null,
        "sourceType": null,
        "shippingAllowanceAmount": "2.5",
        "authenticityPlanSnapshot": "basic",
        "lines": null,
        "shippingDestinationSnapshot": null,
        "commercialTermsSnapshot": {
            "marketplaceSalesFeeAmount": 1.1,
            "marketplaceSalesFeeLines": null,
            "sellerNetAmount": "9.9",
            "sellerItemNetAmount": null,
            "shippingAllowancePercentageBps": null
        }
    })));
    assert_eq!(v[1], None);
    assert_eq!(v[6], s("0.00"));
    assert_eq!(v[8], s("1.1"));
    assert_eq!(v[9], s("[]"));
    assert_eq!(v[10], s("0.00"));
    assert_eq!(v[13], s("9.9"));
    // Allowance and seller shipping payout both fall back to the order's.
    assert_eq!(v[14], s("2.5"));
    assert_eq!(v[16], s("2.5"));
    assert_eq!(v[20], s("12.40"));
    assert_eq!(v[21], s("500"));
    assert_eq!((v[22].clone(), v[24].clone()), (None, None));
    assert_eq!((v[26].clone(), v[27].clone()), (None, s("[]")));
}

#[test]
fn falsy_members_are_kept_where_only_nullish_ones_fall_back() {
    let v = values(terms(json!({
        "sellerItemNetAmount": false,
        "shippingAllowancePercentageBps": 0,
        "marketplaceSalesFeeLines": "none",
        "sellerShippingPayoutAmount": "0"
    })));
    assert_eq!(v[13], s("false"));
    assert_eq!(v[21], s("0"));
    assert_eq!(v[9], s("\"none\""));
    assert_eq!(v[16], s("0"));
    assert_eq!(v[20], s("9.90"));
}

#[test]
fn the_destination_snapshot_follows_javascript() {
    // A truthy primitive or array destination reads no member.
    for destination in [json!("a@b.co"), json!(5), json!(true), json!([1])] {
        let v = values(order(json!({ "shippingDestinationSnapshot": destination })));
        assert_eq!(v[4], None);
        assert_eq!(v[26], s("{}"));
    }
    // A falsy one writes NULL.
    for destination in [json!(""), json!(0), json!(false)] {
        assert_eq!(
            values(order(json!({ "shippingDestinationSnapshot": destination })))[26],
            None
        );
    }
    // Present members are kept, null included; line2 and email only when truthy.
    let v = values(order(json!({
        "shippingDestinationSnapshot": { "name": null, "line2": "Apt 2", "email": " ", "city": 0 }
    })));
    assert_eq!(v[4], None);
    assert_eq!(
        parsed(&v[26]),
        json!({ "name": null, "line2": "Apt 2", "city": 0, "email": " " })
    );
    // A blank email binds NULL and is falsy in the snapshot.
    let v = values(order(
        json!({ "shippingDestinationSnapshot": { "email": "" } }),
    ));
    assert_eq!((v[4].clone(), v[26].clone()), (None, s("{}")));
    // A present email that is not a string has no `trim`, even a falsy one.
    assert_eq!(
        step(
            CREATED,
            order(json!({ "shippingDestinationSnapshot": { "email": 0 } }))
        ),
        Step::Throw("email")
    );
}

#[test]
fn lines_without_evidence_are_skipped() {
    let v = values(order(json!({
        "lines": [
            "x", 3, [1], { "listingEvidenceSnapshot": 0 }, { "listingEvidenceSnapshot": "" },
            { "listingEvidenceSnapshot": [] , "lineId": 7 }
        ]
    })));
    assert_eq!(
        parsed(&v[27]),
        json!([{ "lineId": 7, "listingEvidenceSnapshot": [] }])
    );
    assert_eq!(values(order(json!({ "lines": [] })))[27], s("[]"));
}

#[test]
fn money_follows_the_incumbent_helpers() {
    for (text, cents) in [
        ("0", Some(0)),
        ("1", Some(100)),
        ("1.5", Some(150)),
        ("01.05", Some(105)),
        (" 2.00\n", Some(200)),
        ("\u{feff}3\u{a0}", Some(300)),
        ("9999999999.99", Some(999_999_999_999)),
        ("0000000000009999999999.99", Some(999_999_999_999)),
        ("10000000000.00", None),
        ("99999999999999999999999", None),
        ("1.234", None),
        ("1.", None),
        (".5", None),
        ("-1", None),
        ("+1", None),
        ("1e3", None),
        ("", None),
        ("\u{0661}", None),
        ("1 2", None),
    ] {
        assert_eq!(money_to_cents(text), cents, "{text:?}");
    }
    assert_eq!(format_cents(0), "0.00");
    assert_eq!(format_cents(105), "1.05");
    assert_eq!(normalize(&json!("7")), s("7.00"));
    assert_eq!(normalize(&json!(7)), None);
    assert_eq!(
        sum(Some(&json!("9999999999.00")), &json!("0.99")),
        s("9999999999.99")
    );
    assert_eq!(sum(Some(&json!("9999999999.00")), &json!("1.00")), None);
    assert_eq!(sum(None, &json!("1.00")), None);
    assert_eq!(sum(Some(&json!(1)), &json!("1.00")), None);
}

#[test]
fn the_handler_throws_where_the_incumbent_does() {
    for (data, member) in [
        (
            order(json!({ "shippingDestinationSnapshot": { "email": 5 } })),
            "email",
        ),
        (
            order(json!({ "shippingDestinationSnapshot": { "email": ["a"] } })),
            "email",
        ),
        (
            order(json!({ "commercialTermsSnapshot": null })),
            "commercialTermsSnapshot",
        ),
        (
            {
                let mut d = order(json!({}));
                d.as_object_mut().unwrap().remove("commercialTermsSnapshot");
                d
            },
            "commercialTermsSnapshot",
        ),
        // A primitive snapshot reads no member, so the seller net is missing.
        (
            order(json!({ "commercialTermsSnapshot": "x" })),
            "sellerPayoutAmount",
        ),
        (
            terms(json!({ "sellerNetAmount": null })),
            "sellerPayoutAmount",
        ),
        (
            terms(json!({ "sellerNetAmount": 9.9 })),
            "sellerPayoutAmount",
        ),
        (
            terms(json!({ "sellerNetAmount": "abc" })),
            "sellerPayoutAmount",
        ),
        (
            terms(json!({ "sellerShippingPayoutAmount": 1 })),
            "sellerPayoutAmount",
        ),
        (
            terms(json!({ "sellerPayoutAmount": "1.001" })),
            "sellerPayoutAmount",
        ),
        (
            terms(json!({ "sellerPayoutAmount": false })),
            "sellerPayoutAmount",
        ),
        (
            terms(
                json!({ "sellerNetAmount": "9999999999.99", "sellerShippingPayoutAmount": "0.01" }),
            ),
            "sellerPayoutAmount",
        ),
        (order(json!({ "lines": "ab" })), "lines"),
        (order(json!({ "lines": { "0": {} } })), "lines"),
        (
            order(json!({ "lines": [{ "listingEvidenceSnapshot": 1 }, null] })),
            "line",
        ),
    ] {
        assert_eq!(step(CREATED, data), Step::Throw(member));
    }
    // A throw wins over a stall, as every bind is evaluated before any is sent.
    assert_eq!(
        step(CREATED, order(json!({ "orderId": [1], "lines": 1 }))),
        Step::Throw("lines")
    );
}

#[test]
fn an_unrendered_value_stalls() {
    for key in [
        "orderId",
        "sourceType",
        "sourceReferenceId",
        "buyerAccountId",
        "sellerAccountId",
        "salesTaxAmount",
        "totalAmount",
        "shippingOverageAmount",
        "protectionAmount",
    ] {
        let mut data = order(json!({}));
        data[key] = json!({ "v": 1 });
        assert_eq!(step(CREATED, data), Step::Stall(key), "{key}");
    }
    for key in [
        "marketplaceSalesFeeAmount",
        "termsScheduleId",
        "termsResolvedAt",
        "shippingAllowancePercentageBps",
    ] {
        let mut data = order(json!({}));
        data["commercialTermsSnapshot"][key] = json!([1]);
        assert_eq!(step(CREATED, data), Step::Stall(key), "{key}");
    }
    assert_eq!(
        step(
            CREATED,
            order(json!({ "authenticityPlanSnapshot": { "feeAmount": [1] } }))
        ),
        Step::Stall("authenticityFeeAmount")
    );
    assert_eq!(
        step(
            PENDING,
            json!({ "orderId": "o", "paymentDeadlinePolicy": { "a": 1 } })
        ),
        Step::Stall("paymentDeadlinePolicy")
    );
}

#[test]
fn status_changes_bind_the_order_and_times() {
    assert_eq!(
        step(
            PENDING,
            json!({ "orderId": "ord_1", "pendingPaymentAt": "2026-12-02T00:00:00Z",
                    "paymentDeadlineAt": "2026-12-03T00:00:00Z", "paymentDeadlinePolicy": "standard" })
        ),
        Step::Run(Statement {
            sql: PENDING_SQL,
            values: vec![
                s("ord_1"),
                s("2026-12-02T00:00:00Z"),
                s("2026-12-03T00:00:00Z"),
                s("standard")
            ]
        })
    );
    assert_eq!(
        step(
            CANCELLED,
            json!({ "orderId": "ord_1", "cancelledAt": "2026-12-02T00:00:00Z", "reason": "x" })
        ),
        Step::Run(Statement {
            sql: CANCEL,
            values: vec![s("ord_1"), s("2026-12-02T00:00:00Z")]
        })
    );
    assert_eq!(
        step(READY, json!({ "orderId": 7 })),
        Step::Run(Statement {
            sql: READY_SQL,
            values: vec![s("7"), None]
        })
    );
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "ordering.order.completed",
        "ordering.order.payment-captured",
        "fulfillment.shipment.created",
    ] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(NotAnObject));
        }
    }
}
