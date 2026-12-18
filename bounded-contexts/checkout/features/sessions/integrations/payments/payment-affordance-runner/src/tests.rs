use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "payments.checkout-affordances-acc_1".into(),
        version: 4,
        position: 9,
        kind: PUBLISHED.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:payments:v1"));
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

/// Each statement is the incumbent's text, in its order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../payment-affordance-projection.ts");
    let at = |sql: &str| {
        incumbent
            .find(&format!("`{sql}`"))
            .unwrap_or_else(|| panic!("{sql}"))
    };
    assert!(at(ACCOUNT) < at(CLEAR) && at(CLEAR) < at(INSTRUMENT));
    assert_eq!(incumbent.matches("db.query(").count(), 3);
    assert!(incumbent.contains("if (accountVersion.rowCount === 0) {\n        return;\n      }"));
    assert!(incumbent.contains("for (const instrument of data.savedCheckoutInstruments) {"));
    let members: Vec<String> = INSTRUMENT_MEMBERS
        .iter()
        .map(|m| format!("instrument.{m},"))
        .collect();
    let block = format!(
        "data.accountId,\n            {}\n            data.publishedAt,\n            streamVersion,",
        members.join("\n            ")
    );
    assert!(incumbent.contains(&block), "{block}");
}

#[test]
fn a_publication_binds_the_snapshot_clear_and_each_instrument() {
    let row = fact(json!({
        "accountId": "acc_1",
        "publishedAt": AT,
        "savedCheckoutInstruments": [{
            "instrumentId": "ins_1",
            "paymentMethodCategory": "card",
            "displayLabel": "Visa 4242",
            "confirmationExperience": "inline",
            "readiness": "ready",
            "checkoutEligible": true,
            "isDefault": false,
            "removedAt": null,
            "createdAt": AT,
            "updatedAt": AT,
            "extra": [1],
        }],
    }));
    assert_eq!(
        account(&row).unwrap().unwrap(),
        Statement {
            sql: ACCOUNT,
            values: vec![Some("acc_1".into()), Some(AT.into()), Some("4".into())],
        }
    );
    assert_eq!(
        clear(&row).unwrap(),
        Statement {
            sql: CLEAR,
            values: vec![Some("acc_1".into())],
        }
    );
    let items = instruments(&row).unwrap();
    assert_eq!(
        instrument(&row, &items[0]).unwrap().values,
        vec![
            Some("acc_1".into()),
            Some("ins_1".into()),
            Some("card".into()),
            Some("Visa 4242".into()),
            Some("inline".into()),
            Some("ready".into()),
            Some("true".into()),
            Some("false".into()),
            None,
            Some(AT.into()),
            Some(AT.into()),
            Some(AT.into()),
            Some("4".into()),
        ]
    );
}

/// `for...of` visits an array's elements and a string's code points, and
/// throws on any other value or on reading a member of a null element.
#[test]
fn the_loop_iterates_as_the_incumbent_or_poisons_where_it_throws() {
    let list = |value: Option<Value>| {
        let mut data = json!({"accountId": "acc_1"});
        if let Some(value) = value {
            data["savedCheckoutInstruments"] = value;
        }
        instruments(&fact(data))
    };
    assert_eq!(list(Some(json!([]))), Ok(vec![]));
    assert_eq!(list(Some(json!("a😀"))), Ok(vec![json!("a"), json!("😀")]));
    assert_eq!(list(Some(json!(""))), Ok(vec![]));
    assert_eq!(list(Some(json!([1, true, [], {}]))).map(|v| v.len()), Ok(4));
    for thrown in [
        None,
        Some(Value::Null),
        Some(json!(1)),
        Some(json!(true)),
        Some(json!({})),
    ] {
        assert_eq!(list(thrown), Err(Poison));
    }
    assert_eq!(list(Some(json!([{}, null]))), Err(Poison));
}

/// A primitive element has none of the members: each binds NULL, which the
/// NOT NULL columns refuse on both sides.
#[test]
fn a_primitive_element_binds_undefined_members() {
    let row = fact(json!({"accountId": "acc_1", "publishedAt": AT}));
    let values = instrument(&row, &json!("a")).unwrap().values;
    assert_eq!(values[0].as_deref(), Some("acc_1"));
    assert!(values[1..11].iter().all(Option::is_none));
    assert_eq!(values[11].as_deref(), Some(AT));
}

#[test]
fn members_bind_as_node_postgres_prepares_them() {
    let row = fact(json!({"accountId": 7.0, "publishedAt": 0.1}));
    assert_eq!(
        account(&row).unwrap().unwrap().values,
        vec![Some("7".into()), Some("0.1".into()), Some("4".into())]
    );
    let item = json!({"checkoutEligible": "yes", "isDefault": 1, "readiness": ["r"]});
    assert_eq!(
        instrument(&row, &item),
        Err(Refusal::ArrayBind("readiness"))
    );
    let item = json!({"removedAt": {}});
    assert_eq!(
        instrument(&row, &item),
        Err(Refusal::ObjectBind("removedAt"))
    );
    let row = fact(json!({"accountId": ["acc_1"]}));
    assert_eq!(account(&row), Err(Refusal::ArrayBind("accountId")));
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(account(&fact(json!("text"))), Err(Refusal::Data));
    assert_eq!(account(&fact(Value::Null)), Err(Refusal::Data));
    let mut other = fact(json!("text"));
    other.kind = "payments.payment-created".into();
    assert_eq!(account(&other), Ok(None));
}
