use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "inventory.item-itm_1".into(),
        version: 1,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:inventory:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:channels.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Channels' worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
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
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Channels declares a replay-only group over the one table, with no revision
/// of its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    assert_eq!(subscriptions[0]["filterToEventTypes"], json!(true));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"inventory.channel-fulfillment-item-facts\": () => buildFulfillmentItemProjection(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's handler: its one type, its string checks and its insert.
#[test]
fn the_statement_is_the_incumbent_text() {
    let source = include_str!("../../item-projection.ts");
    for (pinned, count) in [
        ("    \"inventory.item.created\": async (event) => {\n      const { itemId, accountId, productId } = event.data;\n      if (typeof itemId !== \"string\" || typeof accountId !== \"string\" || typeof productId !== \"string\")\n        throw new Error(\"invalid-fulfillment-item-fact\");\n      await db.query(\n        `", 1),
        (format!("`{INSERT}`,\n        [itemId, accountId, productId],\n      );\n    }},\n  }};\n}}\n").as_str(), 1),
        ("async (event)", 1),
        ("db.query(", 1),
    ] {
        assert_eq!(source.matches(pinned).count(), count, "{pinned}");
    }
}

#[test]
fn a_creation_binds_its_three_ids() {
    assert_eq!(
        plan(&fact(
            CREATED,
            json!({ "itemId": "itm_1", "accountId": "acc_1", "productId": "prd::raw", "totalQuantity": 4 })
        )),
        Ok(Some(Statement {
            values: ["itm_1".into(), "acc_1".into(), "prd::raw".into()]
        }))
    );
    assert_eq!(
        plan(&fact(
            CREATED,
            json!({ "itemId": "", "accountId": " \u{e9} ", "productId": "\u{0}" })
        )),
        Ok(Some(Statement {
            values: ["".into(), " \u{e9} ".into(), "\u{0}".into()]
        }))
    );
}

#[test]
fn a_non_string_id_throws() {
    for data in [
        json!({ "accountId": "a", "productId": "p" }),
        json!({ "itemId": null, "accountId": "a", "productId": "p" }),
        json!({ "itemId": "i", "accountId": 7, "productId": "p" }),
        json!({ "itemId": "i", "accountId": "a", "productId": ["p"] }),
        json!({ "itemId": "i", "accountId": "a", "productId": { "p": 1 } }),
        json!({ "itemId": true, "accountId": "a", "productId": "p" }),
        json!({}),
    ] {
        assert_eq!(
            plan(&fact(CREATED, data.clone())),
            Err(Stop::Poison),
            "{data}"
        );
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "inventory.item.adjusted",
        "inventory.hold.placed",
        "catalog.item.created",
    ] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        assert_eq!(plan(&fact(CREATED, payload)), Err(Stop::Data));
    }
}
