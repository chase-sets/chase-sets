use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "authenticity.case-case_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Statement {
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:authenticity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:authenticity.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Authenticity's worker graph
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

/// Authenticity declares a truncating group over its one table, with no
/// revision of its own; its handler set is the case runtime's own, built
/// with the default types, prefixes and batch sizes.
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
        r#"    projectors: [
      createProjectionHandlerSet({
        projectionName: "authenticity-case-projection",
        handlers: buildAuthenticityCaseProjectionHandlers(deps.db),
      }),
    ],"#
    ));
}

/// Each handler runs its one statement, the incumbent's text, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches("db.query").count(), 7);
    let handlers: [(&str, &str, &str); 7] = [
        (
            OPENED,
            OPENED_SQL,
            "        [\n          data.caseId,\n          data.orderId,\n          data.sellerAccountId,\n          data.buyerAccountId,\n          JSON.stringify(data.orderSnapshot),\n          JSON.stringify(data.authenticityPlan),\n          data.openedAt,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],\n",
        ),
        (
            INBOUND_TRACKING,
            INBOUND_TRACKING_SQL,
            "[data.caseId, data.inboundTrackingIdentifier, event.timing.recordedAt, event.streamVersion],",
        ),
        (
            RECEIVED,
            RECEIVED_SQL,
            "[data.caseId, data.receivedAt, event.timing.recordedAt, event.streamVersion],",
        ),
        (
            INSPECTION_STARTED,
            INSPECTION_STARTED_SQL,
            "[data.caseId, data.inspectorAccountId, data.startedAt, event.timing.recordedAt, event.streamVersion],",
        ),
        (
            VERDICT,
            VERDICT_SQL,
            "        [\n          data.caseId,\n          data.verdict,\n          JSON.stringify(data.reasonCodes),\n          JSON.stringify(data.checklistResults),\n          JSON.stringify(data.evidencePhotoRefs),\n          JSON.stringify(data.lineNotes),\n          data.inspectorAccountId,\n          data.decidedAt,\n          event.timing.recordedAt,\n          event.streamVersion,\n        ],\n",
        ),
        (
            FORWARDED,
            FORWARDED_SQL,
            "[data.caseId, data.forwardedAt, data.outboundTrackingIdentifier, event.timing.recordedAt, event.streamVersion],",
        ),
        (
            RETURNED,
            RETURNED_SQL,
            "[data.caseId, data.returnedAt, data.returnReason, event.timing.recordedAt, event.streamVersion],",
        ),
    ];
    // Each handler's body runs from its key to the next key (or the end).
    let starts: Vec<usize> = handlers
        .iter()
        .map(|(kind, _, _)| {
            let key = format!("    \"{kind}\": async (event) => {{\n");
            assert_eq!(incumbent.matches(&key).count(), 1, "{kind}");
            incumbent.find(&key).unwrap()
        })
        .collect();
    assert!(starts.windows(2).all(|w| w[0] < w[1]));
    for (i, (kind, sql, values)) in handlers.iter().enumerate() {
        let end = starts.get(i + 1).copied().unwrap_or(incumbent.len());
        let body = &incumbent[starts[i]..end];
        assert_eq!(body.matches("db.query").count(), 1, "{kind}");
        assert_eq!(body.matches(&format!("`{sql}`")).count(), 1, "{kind}");
        assert_eq!(body.matches(values).count(), 1, "{kind}");
        assert_eq!(
            body.matches("const data = event.data as").count(),
            1,
            "{kind}"
        );
    }
}

fn opened() -> Value {
    json!({
        "caseId": "case_1",
        "orderId": "ord_1",
        "sellerAccountId": "acc_seller",
        "buyerAccountId": "acc_buyer",
        "orderSnapshot": {"orderId": "ord_1", "total": 1e21},
        "authenticityPlan": {"tier": "standard"},
        "openedAt": "2026-11-30T00:00:00.000Z"
    })
}

#[test]
fn an_opening_upserts_the_case_at_its_stream_version() {
    assert_eq!(
        planned(OPENED, opened()),
        Statement {
            sql: OPENED_SQL,
            values: vec![
                s("case_1"),
                s("ord_1"),
                s("acc_seller"),
                s("acc_buyer"),
                s(r#"{"orderId":"ord_1","total":1e+21}"#),
                s(r#"{"tier":"standard"}"#),
                s("2026-11-30T00:00:00.000Z"),
                s(AT),
                s("4"),
            ],
        }
    );
}

/// JSON.stringify of an absent member binds NULL and of a null member the
/// text null; scalars bind through String.
#[test]
fn absent_json_members_and_scalars() {
    let mut data = opened();
    data.as_object_mut().unwrap().remove("orderSnapshot");
    data["authenticityPlan"] = Value::Null;
    data["orderId"] = json!(7.5);
    data["buyerAccountId"] = json!(false);
    data.as_object_mut().unwrap().remove("caseId");
    let values = planned(OPENED, data).values;
    assert_eq!(values[0], None);
    assert_eq!(values[1], s("7.5"));
    assert_eq!(values[3], s("false"));
    assert_eq!(values[4], None);
    assert_eq!(values[5], s("null"));
}

#[test]
fn each_transition_updates_the_case_at_its_stream_version() {
    let cases = [
        (
            INBOUND_TRACKING,
            json!({"caseId": "case_1", "inboundTrackingIdentifier": "1Z", "recordedAt": "x"}),
            INBOUND_TRACKING_SQL,
            vec![s("case_1"), s("1Z"), s(AT), s("4")],
        ),
        (
            RECEIVED,
            json!({"caseId": "case_1", "receivedAt": "2026-12-02T00:00:00.000Z"}),
            RECEIVED_SQL,
            vec![s("case_1"), s("2026-12-02T00:00:00.000Z"), s(AT), s("4")],
        ),
        (
            INSPECTION_STARTED,
            json!({"caseId": "case_1", "inspectorAccountId": "acc_inspector", "startedAt": "t"}),
            INSPECTION_STARTED_SQL,
            vec![s("case_1"), s("acc_inspector"), s("t"), s(AT), s("4")],
        ),
        (
            FORWARDED,
            json!({"caseId": "case_1", "forwardedAt": "t", "outboundTrackingIdentifier": null}),
            FORWARDED_SQL,
            vec![s("case_1"), s("t"), None, s(AT), s("4")],
        ),
        (
            RETURNED,
            json!({"caseId": "case_1", "returnedAt": "t"}),
            RETURNED_SQL,
            vec![s("case_1"), s("t"), None, s(AT), s("4")],
        ),
    ];
    for (kind, data, sql, values) in cases {
        assert_eq!(planned(kind, data), Statement { sql, values }, "{kind}");
    }
}

#[test]
fn a_verdict_binds_its_lists_as_json() {
    assert_eq!(
        planned(
            VERDICT,
            json!({
                "caseId": "case_1",
                "verdict": "authentic",
                "reasonCodes": ["matches-reference"],
                "checklistResults": [{"itemId": "c1", "passed": true}],
                "evidencePhotoRefs": [],
                "inspectorAccountId": "acc_inspector",
                "decidedAt": "t"
            })
        ),
        Statement {
            sql: VERDICT_SQL,
            values: vec![
                s("case_1"),
                s("authentic"),
                s(r#"["matches-reference"]"#),
                s(r#"[{"itemId":"c1","passed":true}]"#),
                s("[]"),
                None,
                s("acc_inspector"),
                s("t"),
                s(AT),
                s("4"),
            ],
        }
    );
}

/// An array is sent as a PostgreSQL array literal and an object as its JSON
/// text in the payload's order, as node-postgres sends them.
#[test]
fn arrays_and_objects_bind_as_node_postgres_sends_them() {
    let mut data = opened();
    data["sellerAccountId"] = json!(["a", null, {"k": 1}]);
    data["buyerAccountId"] = json!({"id": "acc_buyer", "en": [1.0], "2": "x"});
    let values = planned(OPENED, data).values;
    assert_eq!(values[2], s(r#"{"a",NULL,"{\"k\":1}"}"#));
    assert_eq!(values[3], s(r#"{"2":"x","id":"acc_buyer","en":[1]}"#));
    let values = planned(RETURNED, json!({"returnReason": [1]})).values;
    assert_eq!(values[2], s(r#"{"1"}"#));
    // A list bound through JSON.stringify is JSON and no array literal.
    let values = planned(VERDICT, json!({"lineNotes": [1]})).values;
    assert_eq!(values[5], s("[1]"));
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        for payload in [json!("text"), json!([1]), Value::Null] {
            assert_eq!(plan(&fact(kind, payload)), Err(NotAnObject), "{kind}");
        }
    }
    assert_eq!(
        plan(&fact("authenticity.case.viewed", json!("text"))),
        Ok(None)
    );
    assert_eq!(
        plan_data("authenticity.case.viewed", &Map::new(), 1, AT),
        None
    );
}
