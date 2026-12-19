use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "ordering.postage-policy-pol_1".into(),
        version: 2,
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

fn created(over: Value) -> Value {
    let mut data = json!({
        "policyId": "pol_1",
        "label": "Standard",
        "status": "draft",
        "payload": {"flags": ["fragile"], "parcelOunces": 1.0, "policyVersion": "2026-12"},
        "effectiveFrom": "2026-12-01T00:00:00Z",
        "effectiveUntil": null,
        "createdByUserId": "usr_1",
    });
    for (k, v) in over.as_object().unwrap() {
        data[k] = v.clone();
    }
    data
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:ordering:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:ordering.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Ordering's worker graph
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

/// Ordering declares a replay-only group over the two tables, with no
/// revision of its own; its handler set is the postage policy runtime's own.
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
        r#"        projectionName: "ordering-postage-policy-projection",
        handlers: buildPostagePolicyProjectionHandlers(deps.db),"#
    ));
}

/// The statements and their binds are the incumbent's text.
#[test]
fn the_statements_and_binds_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for (sql, count) in [
        (HISTORY_SQL, 1),
        (UPSERT_SQL, 1),
        (REVISE_SQL, 1),
        (EXISTING_SQL, 2),
        (ACTIVATE_SQL, 1),
        (RETIRE_SQL, 1),
    ] {
        assert_eq!(
            incumbent.matches(&format!("`{sql}`")).count(),
            count,
            "{sql}"
        );
    }
    assert_eq!(incumbent.matches(".query").count(), 7);
    assert_eq!(incumbent.matches("await insertHistory(db, {").count(), 4);
    for pinned in [
        "      params.policyId,\n      params.eventType,\n      params.actorUserId,\n      params.reason,\n      params.status,\n      params.payload.policyVersion,\n      JSON.stringify(params.payload),\n      params.effectiveFrom,\n      params.effectiveUntil,\n      params.recordedAt,\n    ],",
        "          data.policyId,\n          data.label,\n          data.status,\n          data.payload.policyVersion,\n          JSON.stringify(data.payload),\n          data.effectiveFrom,\n          data.effectiveUntil,\n          data.createdByUserId,\n          event.timing.recordedAt,\n        ],",
        "          data.policyId,\n          data.label,\n          data.payload.policyVersion,\n          JSON.stringify(data.payload),\n          data.effectiveFrom,\n          data.effectiveUntil,\n          event.timing.recordedAt,\n        ],",
        "        [data.policyId, data.activationReason, event.timing.recordedAt],",
        "        [data.policyId, event.timing.recordedAt],",
        "        eventType: \"created\",\n        actorUserId: data.createdByUserId,\n        reason: null,\n        status: \"draft\",\n        payload: data.payload,\n        effectiveFrom: data.effectiveFrom,\n        effectiveUntil: data.effectiveUntil,",
        "        eventType: \"revised\",\n        actorUserId: data.revisedByUserId,\n        reason: null,\n        status: \"draft\",\n        payload: data.payload,\n        effectiveFrom: data.effectiveFrom,\n        effectiveUntil: data.effectiveUntil,",
        "          eventType: \"activated\",\n          actorUserId: data.activatedByUserId,\n          reason: data.activationReason,\n          status: \"active\",\n          payload: row.payload,\n          effectiveFrom: row.effective_from,\n          effectiveUntil: row.effective_until,",
        "          eventType: \"retired\",\n          actorUserId: data.retiredByUserId,\n          reason: data.retirementReason,\n          status: \"retired\",\n          payload: row.payload,\n          effectiveFrom: row.effective_from,\n          effectiveUntil: row.effective_until,",
        "      const row = existing.rows[0];\n      if (row) {",
    ] {
        assert!(incumbent.contains(pinned), "{pinned}");
    }
}

#[test]
fn a_creation_upserts_the_page_then_appends_draft_history() {
    let Some(Plan::Write([page, history])) = plan(&fact(CREATED, created(json!({})))).unwrap()
    else {
        panic!("write");
    };
    // Keys in lexical order, so the text is the same whether or not
    // serde_json preserves member order; the jsonb cast orders them either way.
    let payload = s(r#"{"flags":["fragile"],"parcelOunces":1,"policyVersion":"2026-12"}"#);
    assert_eq!(page.sql, UPSERT_SQL);
    assert_eq!(
        page.values,
        vec![
            s("pol_1"),
            s("Standard"),
            s("draft"),
            s("2026-12"),
            payload.clone(),
            s("2026-12-01T00:00:00Z"),
            None,
            s("usr_1"),
            s(AT),
        ]
    );
    assert_eq!(history.sql, HISTORY_SQL);
    assert_eq!(
        history.values,
        vec![
            s("pol_1"),
            s("created"),
            s("usr_1"),
            None,
            s("draft"),
            s("2026-12"),
            payload,
            s("2026-12-01T00:00:00Z"),
            None,
            s(AT),
        ]
    );
}

#[test]
fn a_revision_updates_the_page_and_records_draft_history_whatever_its_status() {
    let data = created(json!({"revisedByUserId": "usr_2", "status": "active"}));
    let Some(Plan::Write([page, history])) = plan(&fact(REVISED, data)).unwrap() else {
        panic!("write");
    };
    assert_eq!(page.sql, REVISE_SQL);
    assert_eq!(page.values.len(), 7);
    assert_eq!(page.values[0], s("pol_1"));
    assert_eq!(page.values[2], s("2026-12"));
    assert_eq!(page.values[6], s(AT));
    assert_eq!(history.values[1], s("revised"));
    assert_eq!(history.values[2], s("usr_2"));
    assert_eq!(history.values[4], s("draft"));
}

#[test]
fn transitions_update_the_page_and_build_history_from_the_row_read() {
    let data =
        json!({"policyId": "pol_1", "activatedByUserId": "usr_3", "activationReason": "launch"});
    let Some(Plan::Transition {
        policy,
        update,
        history,
    }) = plan(&fact(ACTIVATED, data)).unwrap()
    else {
        panic!("transition");
    };
    assert_eq!(policy, s("pol_1"));
    assert_eq!(update.sql, ACTIVATE_SQL);
    assert_eq!(update.values, vec![s("pol_1"), s("launch"), s(AT)]);
    let row = history
        .history(
            &json!({"policyVersion": 7, "rate": 0.5}),
            s("2026-12-01T00:00:00.123Z"),
            None,
        )
        .unwrap();
    assert_eq!(
        row.values,
        vec![
            s("pol_1"),
            s("activated"),
            s("usr_3"),
            s("launch"),
            s("active"),
            s("7"),
            s(r#"{"policyVersion":7,"rate":0.5}"#),
            s("2026-12-01T00:00:00.123Z"),
            None,
            s(AT),
        ]
    );

    let data = json!({"policyId": "pol_1", "retiredByUserId": "usr_4"});
    let Some(Plan::Transition {
        update, history, ..
    }) = plan(&fact(RETIRED, data)).unwrap()
    else {
        panic!("transition");
    };
    assert_eq!(update.sql, RETIRE_SQL);
    assert_eq!(update.values, vec![s("pol_1"), s(AT)]);
    let row = history.history(&json!("text"), None, None).unwrap();
    assert_eq!(row.values[1], s("retired"));
    assert_eq!(row.values[3], None);
    assert_eq!(row.values[4], s("retired"));
    // A primitive payload has no policyVersion, as in JavaScript.
    assert_eq!(row.values[5], None);
    assert_eq!(row.values[6], s(r#""text""#));
}

#[test]
fn binds_follow_node_postgres_and_refusals_follow_the_incumbent() {
    // Another type, or any type outside the four, writes nothing.
    assert_eq!(
        plan(&fact("ordering.postage-policy.cloned", json!({}))),
        Ok(None)
    );
    // A non-object payload never reaches a handler: the group stalls.
    assert_eq!(plan(&fact(CREATED, json!("x"))), Err(Stop::Data));
    assert_eq!(plan(&fact(ACTIVATED, json!([1]))), Err(Stop::Data));
    // Reading policyVersion of an absent or null payload throws.
    let mut data = created(json!({}));
    data.as_object_mut().unwrap().remove("payload");
    assert_eq!(plan(&fact(CREATED, data)), Err(Stop::Poison("payload")));
    assert_eq!(
        plan(&fact(REVISED, created(json!({"payload": null})))),
        Err(Stop::Poison("payload"))
    );
    // Numbers and booleans bind as their text; a non-object payload has no
    // version (PostgreSQL then refuses the NOT NULL column).
    let Some(Plan::Write([page, _])) = plan(&fact(
        CREATED,
        created(json!({"label": 1e21, "status": true, "createdByUserId": 7, "payload": [1]})),
    ))
    .unwrap() else {
        panic!("write");
    };
    assert_eq!(page.values[1], s("1e+21"));
    assert_eq!(page.values[2], s("true"));
    assert_eq!(page.values[3], None);
    assert_eq!(page.values[4], s("[1]"));
    assert_eq!(page.values[7], s("7"));
    // An array binds as a PostgreSQL array literal and an object as its text
    // in jsonb key order, which the port refuses.
    assert_eq!(
        plan(&fact(CREATED, created(json!({"label": ["a"]})))),
        Err(Stop::Bind("label"))
    );
    assert_eq!(
        plan(&fact(
            CREATED,
            created(json!({"createdByUserId": {"id": 1.50, "kind": "user"}}))
        )),
        Err(Stop::Bind("createdByUserId"))
    );
    assert_eq!(
        plan(&fact(
            CREATED,
            created(json!({"payload": {"policyVersion": []}}))
        )),
        Err(Stop::Bind("policyVersion"))
    );
    let row = |v: Value| match plan(&fact(RETIRED, json!({"policyId": "p"}))).unwrap() {
        Some(Plan::Transition { history, .. }) => history.history(&v, None, None),
        _ => panic!("transition"),
    };
    assert_eq!(
        row(json!({"policyVersion": ["a"]})),
        Err(Stop::Bind("policyVersion"))
    );
}
