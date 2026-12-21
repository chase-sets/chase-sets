use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.founders-cohort-global".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn write(payload: Value) -> Statement {
    match plan(&fact(CLAIMED, payload)) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:identity.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Identity's worker graph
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
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["streamPrefixes"], json!(STREAM_PREFIXES));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Identity declares a truncating group over the one table, with no
/// revision of its own; its handler set is the founders cohort runtime's own.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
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
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "identity-founders-cohort-projection",
        handlers: buildFoundersCohortProjectionHandlers(deps.db),
      }),"#
    ));
}

/// The statement is the incumbent's text, with its binds in order.
#[test]
fn the_statement_is_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches(&format!("`{CLAIMED_SQL}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    let mut binds: Vec<String> = MEMBERS
        .iter()
        .map(|name| format!("claim.{name},"))
        .collect();
    binds.push("event.streamVersion,".into());
    let block = format!("[\n          {}\n        ],", binds.join("\n          "));
    assert_eq!(incumbent.matches(&block).count(), 1, "{block}");
}

#[test]
fn a_claim_binds_every_member_and_the_stream_version() {
    assert_eq!(
        write(json!({
            "accountId": "acc_1",
            "founderNumber": 7,
            "qualifyingActType": "listing-created",
            "qualifyingActId": "lst_1",
            "claimedAt": AT,
        })),
        Statement {
            sql: CLAIMED_SQL,
            values: vec![
                s("acc_1"),
                s("7"),
                s("listing-created"),
                s("lst_1"),
                s(AT),
                s("4"),
            ],
        }
    );
}

/// Absent and null members bind NULL, scalars their `String` text, arrays the
/// PostgreSQL literal and objects their `JSON.stringify` in own-key order.
#[test]
fn members_bind_as_node_postgres_sends_them() {
    assert_eq!(
        write(json!({"accountId": null, "founderNumber": 7.0, "qualifyingActId": true})).values,
        vec![None, s("7"), None, s("true"), None, s("4")]
    );
    let odd =
        r#"{"accountId":["a\"b",null,[1]],"founderNumber":1e21,"qualifyingActId":{"b":1,"10":2}}"#;
    assert_eq!(
        write(serde_json::from_str(odd).unwrap()).values,
        vec![
            s(r#"{"a\"b",NULL,{"1"}}"#),
            s("1e+21"),
            None,
            s(r#"{"10":2,"b":1}"#),
            None,
            s("4")
        ]
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for payload in [json!("text"), json!([1]), Value::Null] {
        assert_eq!(plan(&fact(CLAIMED, payload)), Err(NotAnObject));
    }
    assert_eq!(
        plan(&fact("identity.other.recorded", json!("text"))),
        Ok(None)
    );
}
