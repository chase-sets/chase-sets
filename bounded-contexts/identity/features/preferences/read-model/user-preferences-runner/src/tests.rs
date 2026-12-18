use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.user-preferences-usr_1".into(),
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
    match plan(&fact(UPDATED, payload)) {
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
    assert_eq!(REPLAY.lease, format!("projection-group:identity.{PROJECTION}"));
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
    assert_eq!(s["checkpointBatchSize"], json!(REPLAY.checkpoint_stride.get()));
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
/// revision of its own; the subscription is the module's own handler set.
#[test]
fn the_context_declares_the_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    assert!(
        !context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .any(|g| g["projectionName"] == json!(PROJECTION))
    );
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
    assert_eq!(TRUNCATE, format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", ")));
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "identity-user-preferences-projection",
        handlers: buildUserPreferencesProjectionHandlers(deps.db),
      }),"#
    ));
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(UPDATED, json!({"locale": ["a"]}))),
        Err(Stall::ArrayBind("locale"))
    );
    assert_eq!(
        plan(&fact(UPDATED, json!({"timeZone": {"k": 1}}))),
        Err(Stall::ObjectBind("timeZone"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(plan(&fact(UPDATED, json!("text"))), Err(Stall::Data));
    assert_eq!(plan(&fact("identity.other.recorded", json!("text"))), Ok(None));
}

/// The statement is the incumbent's text, with its binds in order.
#[test]
fn the_statement_is_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches(&format!("`{UPDATED_SQL}`")).count(), 1);
    assert_eq!(incumbent.matches(".query(").count(), 1);
    let mut binds: Vec<String> = MEMBERS.iter().map(|name| format!("data.{name},")).collect();
    binds.push("event.timing.recordedAt,".into());
    let block = format!("[\n          {}\n        ],", binds.join("\n          "));
    assert_eq!(incumbent.matches(&block).count(), 1, "{block}");
}

#[test]
fn an_update_binds_every_member_and_the_recorded_time() {
    assert_eq!(
        write(json!({
            "userId": "usr_1",
            "colorMode": "dark",
            "density": "compact",
            "reducedMotion": "reduce",
            "locale": "en-US",
            "timeZone": "America/Chicago",
        })),
        Statement {
            sql: UPDATED_SQL,
            values: vec![
                s("usr_1"),
                s("dark"),
                s("compact"),
                s("reduce"),
                s("en-US"),
                s("America/Chicago"),
                s(AT),
            ],
        }
    );
}

/// Absent and null members bind NULL; numbers and booleans bind as `String`.
#[test]
fn absent_members_bind_null_and_scalars_bind_as_text() {
    assert_eq!(
        write(json!({"userId": "usr_1", "colorMode": null, "density": 1e21, "reducedMotion": false})).values,
        vec![s("usr_1"), None, s("1e+21"), s("false"), None, None, s(AT)]
    );
}
