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

fn run(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Run(Statement { sql, values })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:fulfillment:v1"));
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

/// Payments declares a replay-only group over the one table, not required
/// during bootstrap and with no revision of its own, and registers the
/// projection's own handlers.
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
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
            .matches("        \"fulfillment.payments-fulfillment-dispute-evidence-source-projection\": () =>\n          buildPaymentsFulfillmentDisputeEvidenceProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in. `defineProjectorHandlers` only copies
/// the handlers; it validates nothing.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../fulfillment-dispute-evidence-projection.ts");
    let start = source
        .find("export function buildPaymentsFulfillmentDisputeEvidenceProjectionHandlers")
        .unwrap();
    assert_eq!(
        source[start..].trim_end_matches('\n'),
        format!(
            "export function buildPaymentsFulfillmentDisputeEvidenceProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{\n  return {{\n    ...defineProjectorHandlers<\n      Pick<\n        ChaseSetsEventPayloads,\n        | \"fulfillment.shipment.created\"\n        | \"fulfillment.shipment.label-attached\"\n        | \"fulfillment.shipment.dispatched\"\n        | \"fulfillment.shipment.delivered\"\n        | \"fulfillment.shipment.cancelled\"\n      >\n    >({{\n      \"fulfillment.shipment.created\": async (event) => {{\n        const {{ data }} = event;\n\n        await db.query(\n          `{UPSERT}`,\n          [\n            data.shipmentId,\n            data.orderId,\n            data.buyerAccountId,\n            data.sellerAccountId,\n            JSON.stringify(data.shippingDestinationSnapshot ?? null),\n            JSON.stringify(data.lines ?? []),\n            data.createdAt,\n          ],\n        );\n      }},\n      \"fulfillment.shipment.label-attached\": async (event) => {{\n        const {{ data }} = event;\n\n        await db.query(\n          `{LABEL_SQL}`,\n          [data.shipmentId, data.shippingMethod, data.carrierName, data.trackingIdentifier, data.attachedAt],\n        );\n      }},\n      \"fulfillment.shipment.dispatched\": async (event) => {{\n        const {{ data }} = event;\n\n        await db.query(\n          `{DISPATCH_SQL}`,\n          [data.shipmentId, data.dispatchedAt],\n        );\n      }},\n      \"fulfillment.shipment.delivered\": async (event) => {{\n        const {{ data }} = event;\n\n        await db.query(\n          `{DELIVER_SQL}`,\n          [\n            data.shipmentId,\n            data.orderId,\n            data.buyerAccountId,\n            JSON.stringify(data.shippingDestinationSnapshot ?? null),\n            data.trackingIdentifier,\n            data.deliveredAt,\n          ],\n        );\n      }},\n      \"fulfillment.shipment.cancelled\": async (event) => {{\n        const {{ data }} = event;\n        await recordTerminalShipmentStatus(db, data.shipmentId, \"cancelled\", data.cancelledAt);\n      }},\n    }}),\n    \"fulfillment.shipment.returned\": async (event) => {{\n      const data = event.data as {{\n        shipmentId: string;\n        returnedAt: string;\n      }};\n      await recordTerminalShipmentStatus(db, data.shipmentId, \"returned\", data.returnedAt);\n    }},\n  }};\n}}\n\nasync function recordTerminalShipmentStatus(db: PgQueryable, shipmentId: string, status: string, timestamp: string) {{\n  await db.query(\n    `{TERMINAL_SQL}`,\n    [shipmentId, status, timestamp],\n  );\n}}"
        )
    );
}

#[test]
fn a_creation_upserts_the_shipment_with_its_json() {
    let data = json!({
        "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "buy_1", "sellerAccountId": "sel_1",
        "shippingDestinationSnapshot": { "name": "Ada", "postalCode": "78701", "lat": 1.50 },
        "lines": [{ "lineId": "l1", "quantity": 2 }],
        "createdAt": AT,
        "extra": true
    });
    let Step::Run(statement) = step(CREATED, data) else {
        panic!("not run");
    };
    assert_eq!(statement.sql, UPSERT);
    assert_eq!(
        statement.values[..4],
        [s("shp_1"), s("ord_1"), s("buy_1"), s("sel_1")]
    );
    let parsed = |i: usize| -> Value {
        serde_json::from_str(statement.values[i].as_deref().unwrap()).unwrap()
    };
    assert_eq!(
        parsed(4),
        json!({ "name": "Ada", "postalCode": "78701", "lat": 1.5 })
    );
    assert!(statement.values[4].as_deref().unwrap().contains(":1.5"));
    assert_eq!(parsed(5), json!([{ "lineId": "l1", "quantity": 2 }]));
    assert_eq!(statement.values[6], s(AT));
    // Missing and null members: JSON null and an empty array, SQL NULL ids.
    for data in [
        json!({}),
        json!({ "shippingDestinationSnapshot": null, "lines": null, "orderId": null }),
    ] {
        assert_eq!(
            step(CREATED, data),
            run(
                UPSERT,
                vec![None, None, None, None, s("null"), s("[]"), None]
            )
        );
    }
    // Any other value renders as JavaScript renders it.
    assert_eq!(
        step(
            CREATED,
            json!({ "shipmentId": 7, "shippingDestinationSnapshot": false, "lines": "ab", "createdAt": true })
        ),
        run(
            UPSERT,
            vec![s("7"), None, None, None, s("false"), s("\"ab\""), s("true")]
        )
    );
}

#[test]
fn status_changes_bind_their_members() {
    assert_eq!(
        step(
            LABELLED,
            json!({ "shipmentId": "shp_1", "shippingMethod": "ground", "carrierName": "UPS", "trackingIdentifier": "1Z", "attachedAt": AT })
        ),
        run(
            LABEL_SQL,
            vec![s("shp_1"), s("ground"), s("UPS"), s("1Z"), s(AT)]
        )
    );
    assert_eq!(
        step(
            DISPATCHED,
            json!({ "shipmentId": "shp_1", "dispatchedAt": AT })
        ),
        run(DISPATCH_SQL, vec![s("shp_1"), s(AT)])
    );
    assert_eq!(
        step(
            DELIVERED,
            json!({ "shipmentId": "shp_1", "orderId": "ord_1", "buyerAccountId": "buy_1", "trackingIdentifier": null, "deliveredAt": AT })
        ),
        run(
            DELIVER_SQL,
            vec![s("shp_1"), s("ord_1"), s("buy_1"), s("null"), None, s(AT)]
        )
    );
    assert_eq!(
        step(
            DELIVERED,
            json!({ "shippingDestinationSnapshot": ["a", 1] })
        ),
        run(
            DELIVER_SQL,
            vec![None, None, None, s("[\"a\",1]"), None, None]
        )
    );
    assert_eq!(
        step(
            CANCELLED,
            json!({ "shipmentId": "shp_1", "cancelledAt": AT })
        ),
        run(TERMINAL_SQL, vec![s("shp_1"), s("cancelled"), s(AT)])
    );
    assert_eq!(
        step(
            RETURNED,
            json!({ "shipmentId": "shp_1", "returnedAt": AT, "cancelledAt": "x" })
        ),
        run(TERMINAL_SQL, vec![s("shp_1"), s("returned"), s(AT)])
    );
}

#[test]
fn an_unrendered_value_stalls() {
    for (kind, key) in [
        (CREATED, "shipmentId"),
        (CREATED, "sellerAccountId"),
        (CREATED, "createdAt"),
        (LABELLED, "carrierName"),
        (DISPATCHED, "dispatchedAt"),
        (DELIVERED, "trackingIdentifier"),
        (CANCELLED, "cancelledAt"),
        (RETURNED, "shipmentId"),
    ] {
        let mut data = json!({});
        data[key] = json!({ "v": [1] });
        assert_eq!(step(kind, data), Step::Stall(key), "{kind} {key}");
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "fulfillment.shipment.label-voided",
        "fulfillment.return-shipment.created",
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
