use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.shipment-shp_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-09T00:00:00.000Z".into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn steps(kind: &str, data: Value) -> Vec<Step> {
    plan(&fact(kind, data)).unwrap().unwrap()
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Run(Statement { sql, values })
}

/// An insert of one line of shipment shp_1 (order ord_1, created at AT): its
/// id, catalog item, product and quantity.
fn line(values: [Option<&str>; 4]) -> Step {
    let [line, item, product, quantity] = values;
    run(
        INSERT,
        vec![
            s("shp_1"),
            line.map(str::to_owned),
            s("ord_1"),
            item.map(str::to_owned),
            product.map(str::to_owned),
            quantity.map(str::to_owned),
            s(AT),
        ],
    )
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:fulfillment:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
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

/// Pricing declares a replay-only group over the one table, with no revision
/// of its own, and registers the projection's own handlers.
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
    // No explicit name: the worker derives it from the target and projection.
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("          \"fulfillment.pricing-fulfillment-input-projection\": () =>\n            buildPricingFulfillmentInputProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handlers: each statement's text and the order of its
/// awaits and binds. Creation binds the payload's `createdAt`, not the
/// stored fact's time.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let start = source
        .find("export function buildPricingFulfillmentInputProjectionHandlers")
        .unwrap();
    let end = start + source[start..].find("\n}\n").unwrap();
    let handlers = &source[start..end];
    let mut keys: Vec<&str> = Vec::new();
    for l in handlers.lines() {
        if let Some(key) = l.trim().strip_prefix('"')
            && let Some((key, _)) = key.split_once("\": async (event) => {")
        {
            keys.push(key);
        }
    }
    assert_eq!(keys, EVENT_TYPES);
    let created = format!(
        "        await db.query(`{DELETE}`, [data.shipmentId]);\n\n        for (const line of data.lines) {{\n          await db.query(\n            `{INSERT}`,\n            [\n              data.shipmentId,\n              line.lineId,\n              data.orderId,\n              line.catalogItemId,\n              line.productId,\n              line.quantity,\n              data.createdAt,\n            ],\n          );\n        }}\n      }},\n"
    );
    let delivered = format!(
        "        await db.query(\n          `{DELIVER}`,\n          [data.shipmentId, data.deliveredAt],\n        );\n      }},\n"
    );
    let returned = format!(
        "      await db.query(\n        `{RETURN}`,\n        [data.shipmentId, data.returnedAt],\n      );\n    }},\n"
    );
    for (pinned, count) in [
        (created, 1),
        (delivered, 1),
        (returned, 1),
        ("db.query(".to_owned(), 4),
        ("await ".to_owned(), 4),
        ("const { data } = event;".to_owned(), 2),
        ("const data = event.data as {".to_owned(), 1),
        ("event.".to_owned(), 1),
    ] {
        assert_eq!(handlers.matches(pinned.as_str()).count(), count, "{pinned}");
    }
}

#[test]
fn a_creation_deletes_the_shipment_then_inserts_each_line() {
    assert_eq!(
        steps(
            CREATED,
            json!({
                "shipmentId": "shp_1",
                "orderId": "ord_1",
                "createdAt": AT,
                "lines": [
                    { "lineId": "l1", "catalogItemId": "ci_1", "productId": "p1", "quantity": 2 },
                    { "lineId": "l2", "catalogItemId": "ci_2", "productId": "p2", "quantity": "3", "extra": [1] }
                ]
            })
        ),
        vec![
            run(DELETE, vec![s("shp_1")]),
            line([Some("l1"), Some("ci_1"), Some("p1"), Some("2")]),
            line([Some("l2"), Some("ci_2"), Some("p2"), Some("3")]),
        ]
    );
    // A missing createdAt binds NULL, which the table rejects.
    assert_eq!(
        steps(
            CREATED,
            json!({ "shipmentId": "shp_1", "orderId": "ord_1", "lines": [{ "lineId": "l1", "quantity": 1.5 }] })
        ),
        vec![
            run(DELETE, vec![s("shp_1")]),
            run(
                INSERT,
                vec![s("shp_1"), s("l1"), s("ord_1"), None, None, s("1.5"), None]
            ),
        ]
    );
}

#[test]
fn lines_iterate_as_javascript_does() {
    let shipment = json!({ "shipmentId": "shp_1", "orderId": "ord_1", "createdAt": AT });
    let with = |lines: Value| {
        let mut data = shipment.clone();
        data["lines"] = lines;
        steps(CREATED, data)
    };
    // No lines: the delete alone.
    assert_eq!(with(json!([])), vec![run(DELETE, vec![s("shp_1")])]);
    // A primitive or array line reads no member.
    assert_eq!(
        with(json!([7, "x", [1], true])),
        vec![
            run(DELETE, vec![s("shp_1")]),
            line([None; 4]),
            line([None; 4]),
            line([None; 4]),
            line([None; 4]),
        ]
    );
    // A string iterates its code points.
    assert_eq!(with(json!("a\u{1f600}")).len(), 3);
    // A null line throws after the earlier lines.
    assert_eq!(
        with(json!([{ "lineId": "l1" }, null, { "lineId": "l3" }])),
        vec![
            run(DELETE, vec![s("shp_1")]),
            line([Some("l1"), None, None, None]),
            Step::Throw("line"),
        ]
    );
    // Anything else is not iterable and throws after the delete.
    for lines in [json!(null), json!(3), json!({ "0": {} }), json!(false)] {
        assert_eq!(
            with(lines.clone()),
            vec![run(DELETE, vec![s("shp_1")]), Step::Throw("lines")],
            "{lines}"
        );
    }
    let mut missing = shipment.clone();
    missing.as_object_mut().unwrap().remove("lines");
    assert_eq!(
        steps(CREATED, missing),
        vec![run(DELETE, vec![s("shp_1")]), Step::Throw("lines")]
    );
}

#[test]
fn an_array_or_object_bind_stalls_where_node_would_send_it() {
    assert_eq!(
        steps(CREATED, json!({ "shipmentId": ["shp_1"], "lines": [] })),
        vec![Step::Stall("shipmentId")]
    );
    assert_eq!(
        steps(
            CREATED,
            json!({ "shipmentId": "shp_1", "orderId": "ord_1", "createdAt": AT, "lines": [{ "lineId": "l1" }, { "lineId": "l2", "quantity": { "n": 1 } }] })
        ),
        vec![
            run(DELETE, vec![s("shp_1")]),
            line([Some("l1"), None, None, None]),
            Step::Stall("quantity"),
        ]
    );
    assert_eq!(
        steps(
            CREATED,
            json!({ "shipmentId": "shp_1", "orderId": {}, "lines": [{}] })
        ),
        vec![run(DELETE, vec![s("shp_1")]), Step::Stall("orderId")]
    );
    assert_eq!(
        steps(
            CREATED,
            json!({ "shipmentId": "shp_1", "orderId": "ord_1", "createdAt": [AT], "lines": [{}] })
        ),
        vec![run(DELETE, vec![s("shp_1")]), Step::Stall("createdAt")]
    );
    // A null line throws before its binds are prepared.
    assert_eq!(
        steps(
            CREATED,
            json!({ "shipmentId": "shp_1", "orderId": [], "lines": [null] })
        ),
        vec![run(DELETE, vec![s("shp_1")]), Step::Throw("line")]
    );
    assert_eq!(
        steps(RETURNED, json!({ "shipmentId": "s", "returnedAt": [AT] })),
        vec![Step::Stall("returnedAt")]
    );
}

#[test]
fn status_changes_bind_the_shipment_and_time() {
    assert_eq!(
        steps(
            DELIVERED,
            json!({ "shipmentId": "shp_1", "deliveredAt": "2026-12-02T00:00:00Z", "orderId": "x" })
        ),
        vec![run(DELIVER, vec![s("shp_1"), s("2026-12-02T00:00:00Z")])]
    );
    assert_eq!(
        steps(RETURNED, json!({ "shipmentId": 7 })),
        vec![run(RETURN, vec![s("7"), None])]
    );
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "fulfillment.shipment.label-purchased",
        "fulfillment.shipment.cancelled",
        "ordering.order.created",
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
