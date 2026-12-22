use super::*;
use serde_json::json;

const INCUMBENT_LENGTH: usize = 6672;
const INCUMBENT_FNV: u64 = 0x2c33_9e57_ba65_1352;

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

fn planned(kind: &str, payload: Value) -> Statement {
    plan(&fact(kind, payload)).unwrap().unwrap()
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

fn requested(extra: Value) -> Value {
    let mut data = base(json!({
        "attentionId": "fca_1",
        "reason": "low-score",
        "ruleVersion": "r1",
        "rating": 2,
        "priority": "high",
        "ownerId": "usr_2",
        "dueAt": null,
    }));
    data.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    data
}

fn digest(extra: Value) -> Value {
    let mut data = json!({
        "digestId": "dig_1",
        "windowStart": ACTED,
        "windowEnd": AT,
        "groupKey": "team:support",
        "teamKey": "support",
        "recipientUserId": "usr_3",
        "items": [{ "attentionId": "fca_1" }, { "attentionId": "fca_2" }],
        "capped": false,
        "requestedAt": AT,
    });
    data.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    data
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
        CLOSED_SQL,
        "UPDATE customer_feedback_case_attention\n     SET state = 'resolved', closed_at = $2, updated_at = $3, last_stream_version = $4\n     WHERE case_id = $1 AND last_stream_version < $4"
    );
    assert_eq!(
        REOPENED_SQL,
        "UPDATE customer_feedback_case_attention\n     SET closed_at = NULL, updated_at = $2, last_stream_version = $3\n     WHERE case_id = $1 AND last_stream_version < $3"
    );
}

#[test]
fn an_attention_request_inserts_its_row_with_the_triage_due_time() {
    let statement = planned(ATTENTION_REQUESTED, requested(json!({})));
    assert_eq!(statement.sql, ATTENTION_REQUESTED_SQL);
    assert_eq!(
        statement.values,
        [
            s("fca_1"),
            s("fbc_1"),
            s("low-score"),
            s("r1"),
            s("2"),
            s("high"),
            s("usr_2"),
            s(ACTED),
            None,
            s("2026-11-30T16:00:00.000Z"),
            s("pending"),
            s(AT),
            s("4"),
        ]
    );
    for (priority, due) in [
        ("urgent", "2026-11-30T13:00:00.000Z"),
        ("high", "2026-11-30T16:00:00.000Z"),
        ("normal", "2026-12-01T12:00:00.000Z"),
        ("low", "2026-12-02T12:00:00.000Z"),
    ] {
        let statement = planned(
            ATTENTION_REQUESTED,
            requested(json!({ "priority": priority })),
        );
        assert_eq!(statement.values[9], s(due), "{priority}");
    }
    // An offset time is read as V8 does, then rendered in UTC.
    let statement = planned(
        ATTENTION_REQUESTED,
        requested(json!({ "actedAt": "2026-11-30T06:00:00-06:00", "priority": "urgent" })),
    );
    assert_eq!(statement.values[9], s("2026-11-30T13:00:00.000Z"));
    // `ownerId ? "pending" : "no-recipient"` is JavaScript truthiness.
    for (owner, status) in [
        (json!(null), "no-recipient"),
        (json!(""), "no-recipient"),
        (json!(0), "no-recipient"),
        (json!(false), "no-recipient"),
        (json!("usr_2"), "pending"),
        (json!(1), "pending"),
        (json!(true), "pending"),
    ] {
        let statement = planned(ATTENTION_REQUESTED, requested(json!({ "ownerId": owner })));
        assert_eq!(statement.values[10], s(status), "{owner}");
    }
    let mut data = requested(json!({}));
    data.as_object_mut().unwrap().remove("ownerId");
    assert_eq!(
        planned(ATTENTION_REQUESTED, data).values[6..11],
        [
            None,
            s(ACTED),
            None,
            s("2026-11-30T16:00:00.000Z"),
            s("no-recipient")
        ]
    );
}

#[test]
fn an_unusable_triage_due_time_throws_or_stalls() {
    let stop = |extra: Value| plan(&fact(ATTENTION_REQUESTED, requested(extra))).unwrap_err();
    // An unknown priority, or one only an inherited member names, makes the
    // time NaN, and `toISOString` throws.
    for priority in [
        json!("critical"),
        json!("constructor"),
        json!("__proto__"),
        json!("High"),
        json!(1),
        json!(true),
        json!(null),
        json!({ "urgent": 1 }),
    ] {
        assert_eq!(
            stop(json!({ "priority": priority })),
            Stop::Poison,
            "{priority}"
        );
    }
    let mut data = requested(json!({}));
    data.as_object_mut().unwrap().remove("priority");
    assert_eq!(
        plan(&fact(ATTENTION_REQUESTED, data)).unwrap_err(),
        Stop::Poison
    );
    assert_eq!(
        stop(json!({ "priority": ["urgent"] })),
        Stop::ArrayBind("priority")
    );
    // A time V8 reads as NaN throws; one this port does not evaluate stalls.
    for acted in [
        json!(null),
        json!(""),
        json!(true),
        json!({}),
        json!("infinity"),
    ] {
        assert_eq!(stop(json!({ "actedAt": acted })), Stop::Poison, "{acted}");
    }
    let mut data = requested(json!({}));
    data.as_object_mut().unwrap().remove("actedAt");
    assert_eq!(
        plan(&fact(ATTENTION_REQUESTED, data)).unwrap_err(),
        Stop::Poison
    );
    for acted in [
        json!("2026-11-30"),
        json!("Nov 30 2026"),
        json!(1796119200000_i64),
        json!([ACTED]),
    ] {
        assert_eq!(stop(json!({ "actedAt": acted })), Stop::Time, "{acted}");
    }
    // Past year 9999 `toISOString` renders an expanded year; not written here.
    assert_eq!(
        stop(json!({ "actedAt": "9999-12-31T23:30:00.000Z", "priority": "urgent" })),
        Stop::Time
    );
    // The throw comes before node-postgres sees a refused bind.
    assert_eq!(
        stop(json!({ "priority": "critical", "attentionId": ["x"] })),
        Stop::Poison
    );
    assert_eq!(
        stop(json!({ "attentionId": ["x"] })),
        Stop::ArrayBind("attentionId")
    );
}

#[test]
fn case_updates_follow_the_attention_row() {
    let values = |kind: &str, extra: Value| planned(kind, base(extra)).values;
    assert_eq!(
        values(ASSIGNED, json!({ "ownerId": "usr_2" })),
        [s("fbc_1"), s("usr_2"), s(AT), s("4")]
    );
    assert_eq!(values(UNASSIGNED, json!({})), [s("fbc_1"), s(AT), s("4")]);
    assert_eq!(
        values(PRIORITY_SET, json!({ "priority": "urgent" })),
        [s("fbc_1"), s("urgent"), s(AT), s("4")]
    );
    assert_eq!(
        values(DUE_DATE_SET, json!({ "dueAt": null })),
        [s("fbc_1"), None, s(AT), s("4")]
    );
    assert_eq!(
        values(TRIAGED, json!({})),
        [s("fbc_1"), s(ACTED), s(AT), s("4")]
    );
    assert_eq!(
        values(CLOSED, json!({})),
        [s("fbc_1"), s(ACTED), s(AT), s("4")]
    );
    assert_eq!(values(REOPENED, json!({})), [s("fbc_1"), s(AT), s("4")]);
    for (kind, sql) in [
        (ASSIGNED, ASSIGNED_SQL),
        (UNASSIGNED, UNASSIGNED_SQL),
        (PRIORITY_SET, PRIORITY_SET_SQL),
        (DUE_DATE_SET, DUE_DATE_SET_SQL),
        (TRIAGED, TRIAGED_SQL),
        (CLOSED, CLOSED_SQL),
        (REOPENED, REOPENED_SQL),
    ] {
        assert_eq!(planned(kind, base(json!({}))).sql, sql, "{kind}");
    }
    // The attention delivery outcome is stamped with its own time.
    let statement = planned(
        ATTENTION_DELIVERY_OUTCOME_RECORDED,
        base(json!({ "attentionId": "fca_1", "outcome": "sent", "deliveryReference": null })),
    );
    assert_eq!(statement.sql, ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL);
    assert_eq!(
        statement.values,
        [s("fca_1"), s("sent"), None, s(ACTED), s("4")]
    );
}

#[test]
fn a_digest_records_its_run_and_its_delivery() {
    let statement = planned(DIGEST_REQUESTED, digest(json!({})));
    assert_eq!(statement.sql, DIGEST_REQUESTED_SQL);
    assert_eq!(
        statement.values,
        [
            s("dig_1"),
            s(ACTED),
            s(AT),
            s("team:support"),
            s("usr_3"),
            s("2"),
            s("false"),
            s("pending"),
            s(AT),
        ]
    );
    let count = |items: Value| {
        planned(DIGEST_REQUESTED, digest(json!({ "items": items }))).values[5].clone()
    };
    assert_eq!(count(json!([])), s("0"));
    // `length` of a string counts UTF-16 units; of an object, its own member;
    // of a number or boolean, `undefined`.
    assert_eq!(count(json!("a\u{1F600}")), s("3"));
    assert_eq!(count(json!({ "length": 7 })), s("7"));
    assert_eq!(count(json!({})), None);
    assert_eq!(count(json!(5)), None);
    assert_eq!(count(json!(false)), None);
    assert_eq!(
        plan(&fact(
            DIGEST_REQUESTED,
            digest(json!({ "items": { "length": [1] } }))
        ))
        .unwrap_err(),
        Stop::ArrayBind("items.length")
    );
    assert_eq!(
        plan(&fact(DIGEST_REQUESTED, digest(json!({ "items": null })))).unwrap_err(),
        Stop::Poison
    );
    let mut data = digest(json!({ "digestId": ["x"] }));
    data.as_object_mut().unwrap().remove("items");
    assert_eq!(
        plan(&fact(DIGEST_REQUESTED, data)).unwrap_err(),
        Stop::Poison
    );
    let statement = planned(
        DIGEST_REQUESTED,
        digest(json!({ "recipientUserId": null, "capped": true })),
    );
    assert_eq!(
        statement.values[4..8],
        [None, s("2"), s("true"), s("no-recipient")]
    );

    let statement = planned(
        DIGEST_DELIVERY_OUTCOME_RECORDED,
        json!({ "digestId": "dig_1", "outcome": "failed", "deliveryReference": "d_1", "reportedAt": AT }),
    );
    assert_eq!(statement.sql, DIGEST_DELIVERY_OUTCOME_RECORDED_SQL);
    assert_eq!(statement.values, [s("dig_1"), s("failed"), s("d_1"), s(AT)]);
}

#[test]
fn other_facts_write_nothing_and_unported_payloads_stall() {
    for kind in [
        OPENED,
        DISPOSITION_SET,
        WORK_ITEM_LINKED,
        WORK_ITEM_UNLINKED,
        FOLLOW_UP_REQUESTED,
        FOLLOW_UP_SENT,
        FOLLOW_UP_DELIVERY_OUTCOME_RECORDED,
        FOLLOW_UP_OUTCOME_RECORDED,
        FOLLOW_UP_CONSENT_WITHDRAWN,
        RESPONSE_REDACTED,
    ] {
        assert_eq!(
            plan(&fact(kind, base(json!({ "x": [1] })))),
            Ok(None),
            "{kind}"
        );
        // The page read still refuses a payload that is not an object.
        assert_eq!(plan(&fact(kind, json!([1]))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("customer-feedback.case.other", json!(1))),
        Ok(None)
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact(ASSIGNED, base(json!({ "ownerId": { "id": 1 } })))),
        Err(Stop::ObjectBind("ownerId"))
    );
    assert_eq!(
        plan(&fact(UNASSIGNED, base(json!({ "caseId": [1] })))),
        Err(Stop::ArrayBind("caseId"))
    );
    assert_eq!(
        plan(&fact(DIGEST_REQUESTED, digest(json!({ "capped": [true] })))),
        Err(Stop::ArrayBind("capped"))
    );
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
    let mut expected = EVENT_TYPES.to_vec();
    expected.sort_unstable();
    assert_eq!(handlers, expected);
}

/// `context.json` declares the group: its two owned tables, truncated on
/// reset, at the default revision. The handler set is the attention one the
/// case runtime registers, over the context's pool.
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
    let runtime = include_str!("../../../../cases/api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "customer-feedback-case-attention-projection",
        handlers: buildFeedbackAttentionProjectionHandlers(deps.db),
      }),"#
    ));
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every statement is the incumbent's text: the attention and digest
/// statements, `update`'s template and each type's assignments, and the
/// triage SLA minutes. The handler file and the rule are pinned too, so a
/// change to any statement, bind or default fails until the port is
/// revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    for sql in [
        ATTENTION_REQUESTED_SQL,
        ATTENTION_DELIVERY_OUTCOME_RECORDED_SQL,
        DIGEST_REQUESTED_SQL,
        DIGEST_DELIVERY_OUTCOME_RECORDED_SQL,
    ] {
        assert_eq!(
            projection.matches(&format!("        `{sql}`,\n")).count(),
            1,
            "{sql}"
        );
    }
    let template = "    `UPDATE customer_feedback_case_attention\n     SET ${assignments}, updated_at = $${values.length + 2}, last_stream_version = $${values.length + 3}\n     WHERE case_id = $1 AND last_stream_version < $${values.length + 3}`,\n";
    assert!(projection.contains(template));
    for (sql, assignments, call) in [
        (
            ASSIGNED_SQL,
            "owner_id = $2",
            "update(db, event, \"owner_id = $2\", [\n",
        ),
        (
            UNASSIGNED_SQL,
            "owner_id = NULL",
            "update(db, event, \"owner_id = NULL\", []);\n",
        ),
        (
            PRIORITY_SET_SQL,
            "priority = $2",
            "update(db, event, \"priority = $2\", [\n",
        ),
        (
            DUE_DATE_SET_SQL,
            "due_at = $2",
            "update(db, event, \"due_at = $2\", [\n",
        ),
        (
            TRIAGED_SQL,
            "triaged_at = $2",
            "update(db, event, \"triaged_at = $2\", [\n",
        ),
        (
            CLOSED_SQL,
            "state = 'resolved', closed_at = $2",
            "update(db, event, \"state = 'resolved', closed_at = $2\", [\n",
        ),
        (
            REOPENED_SQL,
            "closed_at = NULL",
            "update(db, event, \"closed_at = NULL\", []);\n",
        ),
    ] {
        assert_eq!(projection.matches(call).count(), 1, "{call}");
        let (time, version) = if call.ends_with("[]);\n") {
            (2, 3)
        } else {
            (3, 4)
        };
        assert_eq!(
            sql,
            format!(
                "UPDATE customer_feedback_case_attention\n     SET {assignments}, updated_at = ${time}, last_stream_version = ${version}\n     WHERE case_id = $1 AND last_stream_version < ${version}"
            )
        );
    }
    assert_eq!(
        (projection.len(), fnv(&projection)),
        (INCUMBENT_LENGTH, INCUMBENT_FNV),
        "projection.ts changed: revisit the port"
    );
    let rule = include_str!("../../../domain/attention.ts").replace("\r\n", "\n");
    assert!(rule.contains(
        "  triageSlaMinutes: {\n    urgent: 60,\n    high: 240,\n    normal: 1_440,\n    low: 2_880,\n  },\n"
    ));
    // The whole function, including the rule its policy defaults to.
    assert!(rule.contains(
        "export function triageDueAt(\n  openedAt: string,\n  priority: FeedbackCasePriority,\n  policy: Pick<typeof feedbackAttentionRule, \"triageSlaMinutes\"> = feedbackAttentionRule,\n): string {\n  const minutes = policy.triageSlaMinutes[priority];\n  return new Date(Date.parse(openedAt) + minutes * 60_000).toISOString();\n}\n"
    ));
}
