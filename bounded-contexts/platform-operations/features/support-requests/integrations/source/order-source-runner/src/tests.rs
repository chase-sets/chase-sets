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
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn step(kind: &str, data: Value) -> Step {
    plan(&fact(kind, data)).unwrap().unwrap()
}

fn order(extra: Value) -> Value {
    let mut data = json!({
        "orderId": "ord_1",
        "buyerAccountId": "buy_1",
        "sellerAccountId": "sel_1",
        "totalAmount": "9.99"
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

/// The upsert's binds for order ord_1 with an email and a return context.
fn upsert(email: Option<&str>, context: Value) -> Step {
    Step::Run(Statement {
        sql: UPSERT,
        values: vec![
            s("ord_1"),
            s("buy_1"),
            email.map(str::to_owned),
            s("sel_1"),
            s("9.99"),
            Some(js::stringify(&context)),
        ],
    })
}

/// The return context's parsed lines, for comparing without key order.
fn context(data: Value) -> Value {
    match step(CREATED, data) {
        Step::Run(statement) => {
            serde_json::from_str(statement.values[5].as_deref().unwrap()).unwrap()
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:ordering:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Platform Operations' worker
/// graph declares it, so a change there fails here.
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

/// Platform Operations declares a replay-only group over the one table, with
/// no revision of its own, and registers the projection's own handlers.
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
    assert_eq!(subscriptions[0]["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"ordering.support-order-source-projection\": () => buildSupportOrderSourceProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let start = source
        .find("export function buildSupportOrderSourceProjectionHandlers")
        .unwrap();
    let end = start + source[start..].find("\n}\n").unwrap();
    assert_eq!(
        &source[start..end],
        format!(
            "export function buildSupportOrderSourceProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{\n  return {{\n    \"ordering.order.created\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        buyerAccountId: string;\n        shippingDestinationSnapshot?: {{ email?: string | null }} | null;\n        sellerAccountId: string;\n        totalAmount: string;\n        lines?: Array<{{\n          lineId?: string;\n          listingId?: string;\n          itemTitle?: string;\n          productSummary?: string | null;\n          quantity?: number;\n          gradedCard?: {{\n            gradingCompany?: string;\n            grade?: string;\n            certificationNumber?: string | null;\n          }} | null;\n        }}>;\n      }};\n      const returnContext = (data.lines ?? []).map((line) => ({{\n        lineId: String(line.lineId ?? \"\"),\n        listingId: String(line.listingId ?? \"\"),\n        itemTitle: String(line.itemTitle ?? \"Item\"),\n        productSummary: line.productSummary ?? null,\n        quantity: Math.max(1, Math.trunc(Number(line.quantity ?? 1))),\n        gradedCard: line.gradedCard\n          ? {{\n              gradingCompany: String(line.gradedCard.gradingCompany ?? \"\"),\n              grade: String(line.gradedCard.grade ?? \"\"),\n              certificationNumber: line.gradedCard.certificationNumber ?? null,\n            }}\n          : null,\n      }}));\n\n      await db.query(\n        `{UPSERT}`,\n        [\n          data.orderId,\n          data.buyerAccountId,\n          data.shippingDestinationSnapshot?.email?.trim() || null,\n          data.sellerAccountId,\n          data.totalAmount,\n          JSON.stringify(returnContext),\n        ],\n      );\n    }},\n    \"ordering.order.cancelled\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        cancelledAt: string;\n      }};\n\n      await db.query(\n        `{CANCEL}`,\n        [data.orderId, data.cancelledAt],\n      );\n    }},\n    \"ordering.order.ready-for-fulfillment-recorded\": async (event) => {{\n      const data = event.data as {{\n        orderId: string;\n        readyForFulfillmentAt: string;\n      }};\n\n      await db.query(\n        `{READY_SQL}`,\n        [data.orderId, data.readyForFulfillmentAt],\n      );\n    }},\n  }};"
        )
    );
}

#[test]
fn a_creation_upserts_the_order_with_its_return_context() {
    assert_eq!(
        step(
            CREATED,
            order(json!({
                "shippingDestinationSnapshot": { "email": " Buyer@Example.com\u{a0}", "line1": "x" },
                "lines": [
                    { "lineId": "l1", "listingId": "lst_1", "itemTitle": "Card", "productSummary": "NM", "quantity": 2,
                      "gradedCard": { "gradingCompany": "PSA", "grade": "10", "certificationNumber": "123", "extra": 1 } },
                    { "lineId": 7, "quantity": "2.9", "productSummary": { "a": [1.50] } }
                ]
            }))
        ),
        upsert(
            Some("Buyer@Example.com"),
            json!([
                { "lineId": "l1", "listingId": "lst_1", "itemTitle": "Card", "productSummary": "NM", "quantity": 2,
                  "gradedCard": { "gradingCompany": "PSA", "grade": "10", "certificationNumber": "123" } },
                { "lineId": "7", "listingId": "", "itemTitle": "Item", "productSummary": { "a": [1.5] }, "quantity": 2, "gradedCard": null }
            ])
        )
    );
    // No lines, no destination: an empty context and no email.
    assert_eq!(step(CREATED, order(json!({}))), upsert(None, json!([])));
    assert_eq!(
        step(
            CREATED,
            order(json!({ "lines": null, "shippingDestinationSnapshot": { "email": " \n" } }))
        ),
        upsert(None, json!([]))
    );
    // A destination that is not an object has no email.
    for destination in [json!("a@b"), json!(5), json!(["a@b"]), json!(null)] {
        assert_eq!(
            step(
                CREATED,
                order(json!({ "shippingDestinationSnapshot": destination }))
            ),
            upsert(None, json!([]))
        );
    }
}

#[test]
fn members_coerce_as_javascript_does() {
    let line = |line: Value| context(order(json!({ "lines": [line] })))[0].clone();
    // A primitive or array line reads no member.
    for primitive in [json!(3), json!("ab"), json!([1]), json!(true)] {
        assert_eq!(
            line(primitive),
            json!({ "lineId": "", "listingId": "", "itemTitle": "Item", "productSummary": null, "quantity": 1, "gradedCard": null })
        );
    }
    let coerced = line(json!({
        "lineId": [1, null, [2, "x"]],
        "listingId": { "a": 1 },
        "itemTitle": false,
        "productSummary": 0,
        "gradedCard": "slab"
    }));
    assert_eq!(coerced["lineId"], json!("1,,2,x"));
    assert_eq!(coerced["listingId"], json!("[object Object]"));
    assert_eq!(coerced["itemTitle"], json!("false"));
    assert_eq!(coerced["productSummary"], json!(0));
    assert_eq!(
        coerced["gradedCard"],
        json!({ "gradingCompany": "", "grade": "", "certificationNumber": null })
    );
    for falsy in [json!(0), json!(""), json!(false), json!(null)] {
        assert_eq!(
            line(json!({ "gradedCard": falsy }))["gradedCard"],
            json!(null)
        );
    }
    assert_eq!(
        line(json!({ "gradedCard": [] }))["gradedCard"],
        json!({ "gradingCompany": "", "grade": "", "certificationNumber": null })
    );
    // Math.max(1, Math.trunc(Number(quantity ?? 1))), and JSON's null for
    // NaN and Infinity.
    for (quantity, expected) in [
        (json!(null), json!(1)),
        (json!(0), json!(1)),
        (json!(-4), json!(1)),
        (json!(3.99), json!(3)),
        (json!(1e21), json!(1e21)),
        (json!(" 0x1F "), json!(31)),
        (json!("0b101"), json!(5)),
        (json!("0o17"), json!(15)),
        (json!("-0x1F"), json!(null)),
        (json!("1e3"), json!(1000)),
        (json!(".5e1"), json!(5)),
        (json!("5."), json!(5)),
        (json!(""), json!(1)),
        (json!("abc"), json!(null)),
        (json!("1_0"), json!(null)),
        (json!("inf"), json!(null)),
        (json!("Infinity"), json!(null)),
        (json!("-Infinity"), json!(1)),
        (json!("1e400"), json!(null)),
        (json!(true), json!(1)),
        (json!([]), json!(1)),
        (json!(["7"]), json!(7)),
        (json!([1, 2]), json!(null)),
        (json!({}), json!(null)),
    ] {
        assert_eq!(
            line(json!({ "quantity": quantity }))["quantity"],
            expected,
            "{quantity}"
        );
    }
    let text = match step(
        CREATED,
        order(json!({ "lines": [{ "quantity": "12345678901234567890" }] })),
    ) {
        Step::Run(statement) => statement.values[5].clone().unwrap(),
        other => panic!("{other:?}"),
    };
    assert!(text.contains("\"quantity\":12345678901234567000"), "{text}");
}

#[test]
fn a_throw_comes_before_any_statement() {
    for lines in [json!("ab"), json!(3), json!({ "map": 1 }), json!(true)] {
        assert_eq!(
            step(CREATED, order(json!({ "lines": lines }))),
            Step::Throw("lines")
        );
    }
    assert_eq!(
        step(
            CREATED,
            order(json!({ "lines": [{ "quantity": "0x1ffffffffffffffffff" }, null] }))
        ),
        Step::Throw("line")
    );
    for email in [json!(5), json!(true), json!(["a"]), json!({})] {
        assert_eq!(
            step(
                CREATED,
                order(json!({ "shippingDestinationSnapshot": { "email": email } }))
            ),
            Step::Throw("email")
        );
    }
    // The context's throw comes before the email's.
    assert_eq!(
        step(
            CREATED,
            order(json!({ "lines": [null], "shippingDestinationSnapshot": { "email": 5 } }))
        ),
        Step::Throw("line")
    );
}

#[test]
fn an_unrendered_value_stalls() {
    assert_eq!(
        step(
            CREATED,
            order(json!({ "lines": [{ "quantity": "0x1ffffffffffffffffff" }] }))
        ),
        Step::Stall("quantity")
    );
    for (key, stalled) in [
        ("orderId", "orderId"),
        ("buyerAccountId", "buyerAccountId"),
        ("sellerAccountId", "sellerAccountId"),
        ("totalAmount", "totalAmount"),
    ] {
        let mut data = order(json!({}));
        data[key] = json!([1]);
        assert_eq!(step(CREATED, data), Step::Stall(stalled));
    }
    assert_eq!(
        step(
            CANCELLED,
            json!({ "orderId": "o", "cancelledAt": { "at": AT } })
        ),
        Step::Stall("cancelledAt")
    );
}

#[test]
fn status_changes_bind_the_order_and_time() {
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
        "ordering.order.pending-payment-recorded",
        "ordering.order.completed",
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
