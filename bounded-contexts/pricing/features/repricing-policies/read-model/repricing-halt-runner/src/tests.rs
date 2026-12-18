use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.repricing-halt-acc_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn write(kind: &str, payload: Value) -> Statement {
    match plan(&fact(kind, payload)) {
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:pricing:v1"));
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

/// Pricing declares a replay-only group over the one table, with no
/// revision of its own; its handler set is the repricing policies module's own.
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
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "pricing-repricing-halt-projection",
        handlers: buildRepricingHaltProjectionHandlers(deps.db),
      }),"#
    ));
}

/// The statement is the incumbent's text, with its binds in order.
#[test]
fn the_statement_is_the_incumbent_text() {
    let incumbent = include_str!("../../halt-projection.ts");
    assert_eq!(incumbent.matches(&format!("`{HALT_SQL}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    assert_eq!(
        incumbent
            .matches(r#"[extractIdFromStreamId(event.streamId, "pricing.repricing-halt-"), engaged, changedAt, event.streamVersion],"#)
            .count(),
        1
    );
    assert_eq!(
        incumbent
            .matches(r#"const engaged = event.type === "pricing.repricing-halt.engaged";"#)
            .count(),
        1
    );
    assert_eq!(
        incumbent
            .matches(r#"return { "pricing.repricing-halt.engaged": handler, "pricing.repricing-halt.released": handler };"#)
            .count(),
        1
    );
}

#[test]
fn engagement_and_release_bind_the_seller_flag_time_and_version() {
    assert_eq!(
        write(ENGAGED, json!({"changedAt": "2026-12-01T10:00:00Z"})),
        Statement {
            sql: HALT_SQL,
            values: vec![s("acc_1"), s("true"), s("2026-12-01T10:00:00Z"), s("4")],
        }
    );
    assert_eq!(
        write(RELEASED, json!({"changedAt": 1e21})).values,
        vec![s("acc_1"), s("false"), s("1e+21"), s("4")]
    );
    assert_eq!(write(RELEASED, json!({})).values[2], None);
}

/// extractIdFromStreamId throws while the bind array is built, before any
/// member is bound.
#[test]
fn another_stream_poisons_before_any_bind() {
    let mut row = fact(ENGAGED, json!({"changedAt": ["x"]}));
    row.stream = "pricing.repricing-halts-acc_1".into();
    assert_eq!(plan(&row), Err(Stop::Poison("streamId")));
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(ENGAGED, json!({"changedAt": ["a"]}))),
        Err(Stop::ArrayBind("changedAt"))
    );
    assert_eq!(
        plan(&fact(RELEASED, json!({"changedAt": {"k": 1}}))),
        Err(Stop::ObjectBind("changedAt"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("pricing.repricing-halt.viewed", json!("text"))),
        Ok(None)
    );
}
