use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "catalog.attention-item-itm_1".into(),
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:catalog:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:catalog.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Catalog's worker graph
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
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    assert_eq!(handlers, EVENT_TYPES);
}

/// Catalog declares a truncating group over the one table, with no revision
/// of its own; its handler set is the attention queue module's own.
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
        r#"    createProjectionHandlerSet({
      projectionName: "catalog-attention-dismissal-projection",
      handlers: buildCatalogAttentionDismissalProjectionHandlers(deps.db),
    }),"#
    ));
}

/// The statements are the incumbent's text, with their binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../dismissal-projection.ts");
    for sql in [PARKED_SQL, RESTORED_SQL] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query(").count(), 2);
    for binds in [
        "[row.itemKey, row.kind, row.disposition, row.reason, row.deferredUntil, row.actor, row.updatedAt],",
        "[data.itemKey]);",
        r#"disposition: "dismissed","#,
        r#"disposition: "deferred","#,
        "deferredUntil: null,",
        "deferredUntil: data.deferredUntil,",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(incumbent.matches("reason: data.reason,").count(), 2);
    assert_eq!(
        incumbent
            .matches("updatedAt: event.timing.recordedAt,")
            .count(),
        2
    );
}

#[test]
fn a_dismissal_parks_the_item_without_a_deferral_time() {
    assert_eq!(
        write(
            DISMISSED,
            json!({"itemKey": "k1", "kind": "job", "actor": "usr_1", "reason": "noise", "deferredUntil": "2027-01-01T00:00:00Z"})
        ),
        Statement {
            sql: PARKED_SQL,
            values: vec![
                s("k1"),
                s("job"),
                s("dismissed"),
                s("noise"),
                None,
                s("usr_1"),
                s(AT)
            ],
        }
    );
}

#[test]
fn a_deferral_binds_its_time_and_absent_members_bind_null() {
    assert_eq!(
        write(DEFERRED, json!({"itemKey": "k1", "kind": 7, "actor": true, "deferredUntil": "2027-01-01T00:00:00Z"})).values,
        vec![s("k1"), s("7"), s("deferred"), None, s("2027-01-01T00:00:00Z"), s("true"), s(AT)]
    );
}

#[test]
fn a_restoration_deletes_the_item() {
    assert_eq!(
        write(RESTORED, json!({"itemKey": "k1", "kind": ["ignored"]})),
        Statement {
            sql: RESTORED_SQL,
            values: vec![s("k1")],
        }
    );
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(DISMISSED, json!({"reason": ["a"]}))),
        Err(Stall::ArrayBind("reason"))
    );
    assert_eq!(
        plan(&fact(DEFERRED, json!({"deferredUntil": {"k": 1}}))),
        Err(Stall::ObjectBind("deferredUntil"))
    );
    assert_eq!(
        plan(&fact(RESTORED, json!({"itemKey": {"k": 1}}))),
        Err(Stall::ObjectBind("itemKey"))
    );
    // A dismissal reads no deferral time, so an object there writes as usual.
    assert!(matches!(
        plan(&fact(DISMISSED, json!({"deferredUntil": {"k": 1}}))),
        Ok(Some(_))
    ));
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stall::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("catalog.attention-item.viewed", json!("text"))),
        Ok(None)
    );
}
