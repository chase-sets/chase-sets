use super::*;
use serde_json::json;

const INCUMBENT_LENGTH: usize = 11213;
const INCUMBENT_FNV: u64 = 0x2789_3029_1b68_7f51;

const AT: &str = "2026-12-01T00:00:00.000Z";
const ACTED: &str = "2026-11-30T12:00:00.000Z";
const STREAM: &str = "customer-feedback.feedback-case-abc";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: STREAM.into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> [Statement; 2] {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

/// The current-state statement's binds after `update`'s case, time and version.
fn tail(kind: &str, payload: Value) -> Vec<Option<String>> {
    let [current, _] = planned(kind, payload);
    assert_eq!(current.values[..3], [s("fbc_1"), s(AT), s("4")]);
    current.values[3..].to_vec()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn base(extra: Value) -> Value {
    let mut data = json!({ "caseId": "fbc_1", "actorId": "usr_1", "actedAt": ACTED });
    data.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    data
}

fn opened() -> Value {
    base(json!({
        "openReason": "low-score",
        "priority": "high",
        "sourceResponse": {
            "invitationId": "inv_1",
            "surveyVersion": { "surveyKind": "transactional", "surveyVersion": "v2", "questionVersion": "q3" },
            "rating": 2,
            "submissionIdempotencyKey": "sub_1",
            "submittedAt": ACTED,
        },
        "consent": {
            "status": "granted",
            "version": "c1",
            "statement": "You may contact me",
            "subjectAccountId": "acc_1",
            "purpose": "follow-up",
            "applicability": "this-response",
            "grantedAt": ACTED,
            "withdrawnAt": null,
        },
    }))
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:customer-feedback:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:customer-feedback.{PROJECTION}")
    );
    assert_eq!(
        REPLAY.subscription,
        format!("customer-feedback.{PROJECTION}")
    );
    let mut sorted = EVENT_TYPES.map(String::from).to_vec();
    js::sort(&mut sorted);
    assert_eq!(sorted, EVENT_TYPES.map(String::from).to_vec());
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
}

#[test]
fn every_statement_names_its_placeholders() {
    for (sql, count) in STATEMENTS {
        let highest = (1..=30).filter(|n| sql.contains(&format!("${n}"))).max();
        assert_eq!(highest, Some(count), "{sql}");
    }
    assert_eq!(
        TRIAGED_SQL,
        "UPDATE customer_feedback_feedback_cases\n     SET status = 'triaged', triaged_at = $4, updated_at = $2, last_stream_version = $3\n     WHERE case_id = $1\n       AND last_stream_version < $3"
    );
}

#[test]
fn an_opened_case_inserts_its_response_and_consent() {
    let [current, timeline] = planned(OPENED, opened());
    assert_eq!(current.sql, OPENED_SQL);
    assert_eq!(
        current.values,
        [
            s("fbc_1"),
            s(STREAM),
            s("inv_1"),
            s("transactional"),
            s("v2"),
            s("q3"),
            s("2"),
            s("sub_1"),
            s(ACTED),
            s("low-score"),
            s("high"),
            s("granted"),
            s("c1"),
            s("You may contact me"),
            s("acc_1"),
            s("follow-up"),
            s("this-response"),
            s(ACTED),
            None,
            s(ACTED),
            s(AT),
            s("4"),
        ]
    );
    assert_eq!(timeline.sql, TIMELINE_SQL);
    assert_eq!(
        timeline.values[..5],
        [s("fbc_1"), s("4"), s(OPENED), s("usr_1"), s(ACTED)]
    );
    assert_eq!(timeline.values[6], s(AT));
    let stored: Value = serde_json::from_str(timeline.values[5].as_deref().unwrap()).unwrap();
    assert_eq!(stored, opened());
}

#[test]
fn a_missing_or_null_nested_object_throws_and_a_primitive_reads_undefined() {
    let with = |path: &[&str], value: Value| {
        let mut data = opened();
        let mut at = &mut data;
        for key in &path[..path.len() - 1] {
            at = at.get_mut(*key).unwrap();
        }
        let last = path[path.len() - 1];
        if value == json!("<absent>") {
            at.as_object_mut().unwrap().remove(last);
        } else {
            at[last] = value;
        }
        plan(&fact(OPENED, data))
    };
    for path in [
        &["sourceResponse"][..],
        &["consent"],
        &["sourceResponse", "surveyVersion"],
    ] {
        assert_eq!(with(path, json!("<absent>")), Err(Stop::Poison), "{path:?}");
        assert_eq!(with(path, Value::Null), Err(Stop::Poison), "{path:?}");
    }
    // A string, number, boolean or array reads every member as undefined.
    for value in [json!("x"), json!(0), json!(true), json!([1])] {
        let [current, _] = with(&["consent"], value.clone()).unwrap().unwrap();
        assert!(
            current.values[11..19].iter().all(Option::is_none),
            "{value}"
        );
        let [current, _] = with(&["sourceResponse", "surveyVersion"], value)
            .unwrap()
            .unwrap();
        assert!(current.values[3..6].iter().all(Option::is_none));
    }
    // A throw comes before a refused bind.
    let mut data = opened();
    data["caseId"] = json!({ "id": 1 });
    data["consent"] = Value::Null;
    assert_eq!(plan(&fact(OPENED, data)), Err(Stop::Poison));
}

#[test]
fn updates_bind_the_incumbents_values() {
    assert_eq!(tail(TRIAGED, base(json!({}))), [s(ACTED)]);
    assert_eq!(
        tail(ASSIGNED, base(json!({ "ownerId": "usr_2" }))),
        [s("usr_2")]
    );
    assert_eq!(
        tail(UNASSIGNED, base(json!({}))),
        Vec::<Option<String>>::new()
    );
    assert_eq!(tail(PRIORITY_SET, base(json!({ "priority": 7 }))), [s("7")]);
    assert_eq!(tail(DUE_DATE_SET, base(json!({ "dueAt": null }))), [None]);
    assert_eq!(
        tail(
            DISPOSITION_SET,
            base(json!({ "disposition": "duplicate", "duplicateOfCaseId": "fbc_0" }))
        ),
        [s("duplicate"), s("fbc_0"), s(ACTED)]
    );
    assert_eq!(
        tail(
            FOLLOW_UP_OUTCOME_RECORDED,
            base(json!({ "outcome": "resolved" }))
        ),
        [s("resolved")]
    );
    assert_eq!(
        tail(
            ATTENTION_DELIVERY_OUTCOME_RECORDED,
            base(json!({ "outcome": "sent", "deliveryReference": "d_1" }))
        ),
        [s("sent"), s("d_1")]
    );
    assert_eq!(
        tail(FOLLOW_UP_CONSENT_WITHDRAWN, base(json!({}))),
        [s(ACTED)]
    );
    assert_eq!(
        tail(
            RESPONSE_REDACTED,
            base(json!({ "scope": "response-content" }))
        ),
        [s(ACTED), s("response-content")]
    );
    assert_eq!(tail(CLOSED, base(json!({}))), [s(ACTED)]);
    assert_eq!(tail(REOPENED, base(json!({ "actedAt": 1.5 }))), [s("1.5")]);
}

#[test]
fn follow_up_defaults_apply_only_to_nullish_members() {
    assert_eq!(
        tail(
            FOLLOW_UP_REQUESTED,
            base(json!({ "recipientAccountId": "acc_1" }))
        ),
        [s("pending"), s("web"), s("1")]
    );
    assert_eq!(
        tail(
            FOLLOW_UP_REQUESTED,
            base(json!({ "channel": null, "templateVersion": 0 }))
        ),
        [s("no-recipient"), s("web"), s("0")]
    );
    for falsy in [json!(""), json!(0), json!(-0.0), json!(false), Value::Null] {
        assert_eq!(
            tail(ATTENTION_REQUESTED, base(json!({ "ownerId": falsy }))),
            [s("no-recipient")]
        );
    }
    for truthy in [json!("u"), json!(1), json!(true), json!([]), json!({})] {
        assert_eq!(
            tail(
                FOLLOW_UP_REQUESTED,
                base(json!({ "recipientAccountId": truthy, "channel": "sms" }))
            )[..2],
            [s("pending"), s("sms")]
        );
    }
    assert_eq!(
        tail(
            FOLLOW_UP_SENT,
            base(json!({ "deliveryReference": "d_1", "templateVersion": 2 }))
        ),
        [s("d_1"), s("web"), s("2"), s(ACTED)]
    );
    // `?? null` leaves an absent channel and template version null.
    assert_eq!(
        tail(
            FOLLOW_UP_DELIVERY_OUTCOME_RECORDED,
            base(json!({ "outcome": "sent" }))
        ),
        [s("sent"), None, None, None, s(ACTED)]
    );
}

#[test]
fn work_items_render_as_javascript_does() {
    assert_eq!(
        tail(
            WORK_ITEM_LINKED,
            base(json!({ "workItem": { "kind": "issue", "reference": 1.0 } }))
        ),
        [s(r#"[{"kind":"issue","reference":1}]"#)]
    );
    assert_eq!(tail(WORK_ITEM_LINKED, base(json!({}))), [s("[null]")]);
    assert_eq!(
        tail(
            WORK_ITEM_UNLINKED,
            base(json!({ "workItem": { "kind": "issue", "reference": "r", "title": "t" } }))
        ),
        [s(r#"{"kind":"issue","reference":"r"}"#)]
    );
    assert_eq!(
        tail(
            WORK_ITEM_UNLINKED,
            base(json!({ "workItem": { "reference": null } }))
        ),
        [s(r#"{"reference":null}"#)]
    );
    for primitive in [json!("x"), json!(3), json!([1])] {
        assert_eq!(
            tail(WORK_ITEM_UNLINKED, base(json!({ "workItem": primitive }))),
            [s("{}")]
        );
    }
    for nullish in [base(json!({})), base(json!({ "workItem": null }))] {
        assert_eq!(plan(&fact(WORK_ITEM_UNLINKED, nullish)), Err(Stop::Poison));
    }
}

#[test]
fn unported_binds_and_payloads_stall_and_other_facts_pass() {
    assert_eq!(
        plan(&fact(ASSIGNED, base(json!({ "ownerId": ["a"] })))),
        Err(Stop::ArrayBind("ownerId"))
    );
    assert_eq!(
        plan(&fact(CLOSED, base(json!({ "actorId": { "id": 1 } })))),
        Err(Stop::ObjectBind("actorId"))
    );
    assert_eq!(
        plan(&fact(
            FOLLOW_UP_REQUESTED,
            base(json!({ "channel": ["web"] }))
        )),
        Err(Stop::ArrayBind("channel"))
    );
    assert_eq!(plan(&fact(CLOSED, json!([1]))), Err(Stop::Data));
    assert_eq!(plan(&fact(CLOSED, json!("x"))), Err(Stop::Data));
    assert_eq!(
        plan(&fact("customer-feedback.survey.submitted", json!(1))),
        Ok(None)
    );
}

#[test]
fn the_timeline_keeps_every_member_of_the_fact() {
    let data = base(
        json!({ "big": 1152921504606846976u64, "tiny": 2.5e-7, "nested": { "b": 1, "a": [1.0] } }),
    );
    let [_, timeline] = planned(UNASSIGNED, data.clone());
    assert_eq!(
        timeline.values[5].as_deref(),
        Some(js::stringify(&data).as_str())
    );
    assert!(
        timeline.values[5]
            .as_deref()
            .unwrap()
            .contains(r#""tiny":2.5e-7"#)
    );
    // A missing actor or time binds null; PostgreSQL refuses it on both sides.
    let [_, timeline] = planned(UNASSIGNED, json!({ "caseId": "fbc_1" }));
    assert_eq!(timeline.values[3..5], [None, None]);
}

/// The replay is the incumbent subscription as Customer Feedback's worker
/// graph contract records it.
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

/// `context.json` declares the group: its two owned tables, truncated on
/// reset, at the default revision. The handler set is the case runtime's own,
/// over the context's pool.
#[test]
fn the_context_declares_the_truncated_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert!(groups[0].get("handlerKind").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "customer-feedback-feedback-case-projection",
        handlers: buildFeedbackCaseProjectionHandlers(deps.db),
      }),"#
    ));
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every statement is the incumbent's text: the insert, the timeline insert,
/// `update`'s template and each type's assignments. The whole handler file is
/// pinned too, so a change to any statement, bind or default fails until the
/// port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    assert!(projection.contains(&format!("        `{OPENED_SQL}`,\n")));
    assert!(projection.contains(&format!("    `{TIMELINE_SQL}`,\n")));
    let template = "    `UPDATE customer_feedback_feedback_cases\n     SET ${assignments}, updated_at = $2, last_stream_version = $3\n     WHERE case_id = $1\n       AND last_stream_version < $3`,\n";
    assert!(projection.contains(template));
    let head = "UPDATE customer_feedback_feedback_cases\n     SET ";
    let tail = ", updated_at = $2, last_stream_version = $3\n     WHERE case_id = $1\n       AND last_stream_version < $3";
    for (sql, _) in &STATEMENTS[1..STATEMENTS.len() - 1] {
        let assignments = sql
            .strip_prefix(head)
            .and_then(|rest| rest.strip_suffix(tail))
            .unwrap();
        assert!(
            projection.contains(&format!("`{assignments}`"))
                || projection.contains(&format!("\"{assignments}\"")),
            "{assignments}"
        );
    }
    assert_eq!(
        (projection.len(), fnv(&projection)),
        (INCUMBENT_LENGTH, INCUMBENT_FNV),
        "projection.ts changed: revisit the port"
    );
}
