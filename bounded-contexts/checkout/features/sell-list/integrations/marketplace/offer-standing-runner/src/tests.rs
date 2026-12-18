use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "marketplace.seller-listing-availability-acc_1".into(),
        version: 4,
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:marketplace:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:checkout.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Checkout's worker graph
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
    let mut types = EVENT_TYPES.to_vec();
    handlers.sort_unstable();
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Checkout declares the subscription and a truncating group over its one
/// table, with no revision of its own.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["subscriptionName"],
        json!(REPLAY.subscription)
    );
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert_eq!(subscriptions[0]["filterToEventTypes"], json!(true));
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

/// The statement is the incumbent's text, bound as the incumbent binds it.
#[test]
fn the_statement_is_the_incumbent_text() {
    let incumbent = include_str!("../../offer-standing.ts");
    assert_eq!(incumbent.matches(&format!("`{STANDING}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    assert!(incumbent.contains("[event.data.accountId, offersAway, event.streamVersion],"));
    assert!(incumbent.contains(&format!("\"{DISABLED}\": project(true),")));
    assert!(incumbent.contains(&format!("\"{ENABLED}\": project(false),")));
}

#[test]
fn disabled_offers_mark_the_account_away_and_enabled_bring_it_back() {
    let data = json!({"accountId": "acc_1", "listingId": "lst_1"});
    assert_eq!(
        standing(&fact(DISABLED, data.clone())).unwrap().unwrap(),
        Statement {
            sql: STANDING,
            values: vec![Some("acc_1".into()), Some("true".into()), Some("4".into())],
        }
    );
    assert_eq!(
        standing(&fact(ENABLED, data)).unwrap().unwrap().values,
        vec![Some("acc_1".into()), Some("false".into()), Some("4".into())]
    );
}

#[test]
fn the_account_binds_as_node_postgres_prepares_it() {
    let account = |value: Value| {
        standing(&fact(DISABLED, json!({"accountId": value})))
            .map(|s| s.unwrap().values.into_iter().next().unwrap())
    };
    assert_eq!(account(json!(7.0)), Ok(Some("7".into())));
    assert_eq!(account(json!(0.1)), Ok(Some("0.1".into())));
    assert_eq!(account(json!(1e21)), Ok(Some("1e+21".into())));
    assert_eq!(account(json!(true)), Ok(Some("true".into())));
    assert_eq!(account(json!("")), Ok(Some(String::new())));
    assert_eq!(account(Value::Null), Ok(None));
    assert_eq!(
        standing(&fact(ENABLED, json!({}))).unwrap().unwrap().values[0],
        None
    );
    assert_eq!(account(json!(["acc_1"])), Err(Refusal::ArrayBind));
    assert_eq!(account(json!({"id": "acc_1"})), Err(Refusal::ObjectBind));
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(standing(&fact(DISABLED, json!("text"))), Err(Refusal::Data));
    assert_eq!(standing(&fact(ENABLED, Value::Null)), Err(Refusal::Data));
    assert_eq!(
        standing(&fact("marketplace.listing.created", json!("text"))),
        Ok(None)
    );
}
