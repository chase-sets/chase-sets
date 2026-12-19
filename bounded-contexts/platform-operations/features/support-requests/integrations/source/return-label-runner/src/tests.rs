use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "fulfillment.return-shipment-rsh_1".into(),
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

/// Platform Operations declares a replay-only group over the one table,
/// required during bootstrap with no revision of its own, and registers the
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
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"fulfillment.support-return-label-source-projection\": () =>\n          buildSupportReturnLabelSourceProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handlers, byte for byte: each statement, its binds and
/// the order they are evaluated in.
#[test]
fn the_handlers_are_the_incumbent_text() {
    let source = include_str!("../../return-label-source-projection.ts");
    let start = source
        .find("export function buildSupportReturnLabelSourceProjectionHandlers")
        .unwrap();
    assert_eq!(
        source[start..].trim_end_matches('\n'),
        format!(
            "export function buildSupportReturnLabelSourceProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{\n  const projectRequested = async (event: Parameters<ProjectorHandlerMap[string]>[0]) => {{\n    const data = event.data as {{\n      returnShipmentId: string;\n      supportRequestId: string;\n      costPayer: string;\n      shipByDeadlineAt: string;\n      returnByDeadlineAt: string;\n      requestedAt: string;\n    }};\n    await db.query(\n      `{REQUESTED_SQL}`,\n      [\n        data.supportRequestId,\n        data.returnShipmentId,\n        data.costPayer,\n        data.shipByDeadlineAt,\n        data.returnByDeadlineAt,\n        data.requestedAt,\n      ],\n    );\n  }};\n\n  async function advance(returnShipmentId: string, status: string, occurredAt: string): Promise<void> {{\n    await db.query(\n      `{ADVANCE_SQL}`,\n      [returnShipmentId, status, occurredAt],\n    );\n  }}\n\n  return {{\n    \"fulfillment.return-shipment.requested.v1\": projectRequested,\n    \"fulfillment.return-shipment.requested.v2\": projectRequested,\n    \"fulfillment.return-shipment.label-ready.v1\": async (event) => {{\n      const data = event.data as {{\n        returnShipmentId: string;\n        trackingIdentifier: string;\n        labelDocumentUrl: string;\n        postageAmountCents: number | null;\n        postageCurrency: string | null;\n        readyAt: string;\n      }};\n      await db.query(\n        `{LABEL_READY_SQL}`,\n        [\n          data.returnShipmentId,\n          data.trackingIdentifier,\n          data.labelDocumentUrl,\n          data.postageAmountCents,\n          data.postageCurrency,\n          data.readyAt,\n        ],\n      );\n    }},\n    \"fulfillment.return-shipment.label-purchase-failed.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; failureReason: string; failedAt: string }};\n      await db.query(\n        `{LABEL_FAILED_SQL}`,\n        [data.returnShipmentId, data.failureReason, data.failedAt],\n      );\n    }},\n    \"fulfillment.return-shipment.label-voided.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; voidedAt: string }};\n      await db.query(\n        `{LABEL_VOIDED_SQL}`,\n        [data.returnShipmentId, data.voidedAt],\n      );\n    }},\n    \"fulfillment.return-shipment.carrier-accepted.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; occurredAt: string }};\n      await advance(data.returnShipmentId, \"carrier-accepted\", data.occurredAt);\n    }},\n    \"fulfillment.return-shipment.in-transit-recorded.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; occurredAt: string }};\n      await advance(data.returnShipmentId, \"in-transit\", data.occurredAt);\n    }},\n    \"fulfillment.return-shipment.delivered.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; deliveredAt: string }};\n      await advance(data.returnShipmentId, \"delivered\", data.deliveredAt);\n    }},\n    \"fulfillment.return-shipment.cancelled.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; cancelledAt: string }};\n      await advance(data.returnShipmentId, \"cancelled\", data.cancelledAt);\n    }},\n    \"fulfillment.return-shipment.expired.v1\": async (event) => {{\n      const data = event.data as {{ returnShipmentId: string; expiredAt: string }};\n      await advance(data.returnShipmentId, \"expired\", data.expiredAt);\n    }},\n  }};\n}}"
        )
    );
}

#[test]
fn both_request_versions_upsert_the_label_source() {
    let data = json!({
        "supportRequestId": "sr_1", "returnShipmentId": "rsh_1", "costPayer": "seller",
        "shipByDeadlineAt": "2026-12-05T00:00:00Z", "returnByDeadlineAt": "2026-12-10T00:00:00Z",
        "requestedAt": AT, "carrier": "ups"
    });
    let expected = run(
        REQUESTED_SQL,
        vec![
            s("sr_1"),
            s("rsh_1"),
            s("seller"),
            s("2026-12-05T00:00:00Z"),
            s("2026-12-10T00:00:00Z"),
            s(AT),
        ],
    );
    assert_eq!(step(REQUESTED_V1, data.clone()), expected);
    assert_eq!(step(REQUESTED_V2, data), expected);
    assert_eq!(
        step(
            REQUESTED_V2,
            json!({ "supportRequestId": 7, "costPayer": false })
        ),
        run(
            REQUESTED_SQL,
            vec![s("7"), None, s("false"), None, None, None]
        )
    );
}

#[test]
fn label_facts_bind_their_members() {
    assert_eq!(
        step(
            LABEL_READY,
            json!({ "returnShipmentId": "rsh_1", "trackingIdentifier": "1Z", "labelDocumentUrl": "https://l",
                    "postageAmountCents": 812, "postageCurrency": "USD", "readyAt": AT })
        ),
        run(
            LABEL_READY_SQL,
            vec![
                s("rsh_1"),
                s("1Z"),
                s("https://l"),
                s("812"),
                s("USD"),
                s(AT)
            ]
        )
    );
    assert_eq!(
        step(
            LABEL_READY,
            json!({ "returnShipmentId": "rsh_1", "postageAmountCents": 8.5 })
        ),
        run(
            LABEL_READY_SQL,
            vec![s("rsh_1"), None, None, s("8.5"), None, None]
        )
    );
    assert_eq!(
        step(
            LABEL_FAILED,
            json!({ "returnShipmentId": "rsh_1", "failureReason": "declined", "failedAt": AT })
        ),
        run(LABEL_FAILED_SQL, vec![s("rsh_1"), s("declined"), s(AT)])
    );
    assert_eq!(
        step(
            LABEL_VOIDED,
            json!({ "returnShipmentId": "rsh_1", "voidedAt": AT })
        ),
        run(LABEL_VOIDED_SQL, vec![s("rsh_1"), s(AT)])
    );
}

#[test]
fn milestones_advance_the_status_with_their_time() {
    for (kind, status, at) in [
        (CARRIER_ACCEPTED, "carrier-accepted", "occurredAt"),
        (IN_TRANSIT, "in-transit", "occurredAt"),
        (DELIVERED, "delivered", "deliveredAt"),
        (CANCELLED, "cancelled", "cancelledAt"),
        (EXPIRED, "expired", "expiredAt"),
    ] {
        let mut data = json!({ "returnShipmentId": "rsh_1", "occurredAt": "other" });
        data[at] = json!(AT);
        assert_eq!(
            step(kind, data),
            run(ADVANCE_SQL, vec![s("rsh_1"), s(status), s(AT)]),
            "{kind}"
        );
    }
    // Only the handler's own time member is read.
    assert_eq!(
        step(
            DELIVERED,
            json!({ "returnShipmentId": "rsh_1", "occurredAt": AT })
        ),
        run(ADVANCE_SQL, vec![s("rsh_1"), s("delivered"), None])
    );
}

#[test]
fn an_unrendered_value_stalls() {
    for (kind, key) in [
        (REQUESTED_V1, "supportRequestId"),
        (REQUESTED_V2, "returnByDeadlineAt"),
        (LABEL_READY, "postageAmountCents"),
        (LABEL_FAILED, "failureReason"),
        (LABEL_VOIDED, "voidedAt"),
        (EXPIRED, "returnShipmentId"),
    ] {
        let mut data = json!({});
        data[key] = json!([1]);
        assert_eq!(step(kind, data), Step::Stall(key), "{kind} {key}");
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "fulfillment.return-shipment.requested.v3",
        "fulfillment.return-shipment.facility-intake-completed.v1",
        "fulfillment.shipment.delivered",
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
