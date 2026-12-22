use super::*;
use serde_json::json;

const INCUMBENT_LENGTH: usize = 5364;
const INCUMBENT_FNV: u64 = 0x78ca_e8bb_c4b9_7d6d;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "platform-operations.platform-feedback-pfb_1";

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

/// A bind the statement parses as `jsonb`, which keeps no member order.
fn parsed(value: &Option<String>) -> Value {
    serde_json::from_str(value.as_deref().unwrap()).unwrap()
}

fn submitted() -> Value {
    json!({
        "feedbackId": "pfb_1",
        "userId": "usr_1",
        "accountId": "acc_1",
        "rating": 4,
        "topic": "listing",
        "comment": "Fine",
        "followUpConsent": true,
        "workflow": "seller-listing",
        "sourceRoutePath": "/account/listings",
        "relatedEntities": [{ "type": "listing", "id": "lst_1" }],
        "relatedEntityKey": "listing:lst_1",
        "submittedAt": AT,
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:platform-operations:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
    assert_eq!(
        REPLAY.subscription,
        format!("platform-operations.{PROJECTION}")
    );
    let mut sorted = EVENT_TYPES.map(String::from).to_vec();
    js::sort(&mut sorted);
    assert_eq!(sorted, EVENT_TYPES.map(String::from).to_vec());
}

#[test]
fn every_statement_names_its_placeholders() {
    for (sql, count) in STATEMENTS {
        let highest = (1..=30).filter(|n| sql.contains(&format!("${n}"))).max();
        assert_eq!(highest, Some(count), "{sql}");
    }
}

#[test]
fn a_submission_binds_its_members_and_related_entities_json() {
    let statement = planned(SUBMITTED, submitted());
    assert_eq!(statement.sql, SUBMITTED_SQL);
    assert_eq!(
        parsed(&statement.values[9]),
        json!([{ "type": "listing", "id": "lst_1" }])
    );
    let mut values = statement.values;
    values[9] = None;
    assert_eq!(
        values,
        [
            s("pfb_1"),
            s("usr_1"),
            s("acc_1"),
            s("4"),
            s("listing"),
            s("Fine"),
            s("true"),
            s("seller-listing"),
            s("/account/listings"),
            None,
            s("listing:lst_1"),
            s(AT),
        ]
    );
    // `JSON.stringify(undefined)` binds NULL; a null member renders "null".
    let mut data = submitted();
    data.as_object_mut().unwrap().remove("relatedEntities");
    data["comment"] = Value::Null;
    data["rating"] = json!(2.5e-7);
    let values = planned(SUBMITTED, data).values;
    assert_eq!(values[9], None);
    assert_eq!(values[5], None);
    assert_eq!(values[3], s("2.5e-7"));
    let mut data = submitted();
    data["relatedEntities"] = Value::Null;
    assert_eq!(planned(SUBMITTED, data).values[9], s("null"));
}

#[test]
fn a_dismissed_prompt_binds_its_snooze() {
    let statement = planned(
        PROMPT_DISMISSED,
        json!({
            "promptId": "pfp_1",
            "userId": "usr_1",
            "accountId": "acc_1",
            "workflow": "checkout",
            "sourceRoutePath": "/checkout",
            "relatedEntities": [],
            "dismissedAt": AT,
            "snoozedUntil": "2026-12-08T00:00:00.000Z",
        }),
    );
    assert_eq!(statement.sql, PROMPT_DISMISSED_SQL);
    assert_eq!(
        statement.values,
        [
            s("pfp_1"),
            s("usr_1"),
            s("acc_1"),
            s("checkout"),
            s("/checkout"),
            s("[]"),
            None,
            s(AT),
            s("2026-12-08T00:00:00.000Z"),
        ]
    );
}

#[test]
fn reviews_and_archives_bind_the_operator_and_time() {
    let reviewed = planned(
        REVIEWED,
        json!({ "feedbackId": "pfb_1", "reviewedByUserId": "usr_9", "reviewedAt": AT }),
    );
    assert_eq!(reviewed.sql, REVIEWED_SQL);
    assert_eq!(reviewed.values, [s("pfb_1"), s("usr_9"), s(AT)]);
    let archived = planned(
        ARCHIVED,
        json!({ "feedbackId": "pfb_1", "archivedByUserId": 7 }),
    );
    assert_eq!(archived.sql, ARCHIVED_SQL);
    assert_eq!(archived.values, [s("pfb_1"), s("7"), None]);
}

#[test]
fn an_operator_note_renders_as_javascript_does() {
    let statement = planned(
        OPERATOR_NOTE_RECORDED,
        json!({
            "recordedAt": AT,
            "body": "Called back",
            "feedbackId": "pfb_1",
            "noteId": "note_1",
            "recordedByUserId": "usr_9",
            "extra": true,
        }),
    );
    assert_eq!(statement.sql, OPERATOR_NOTE_RECORDED_SQL);
    assert_eq!(statement.values[0], s("pfb_1"));
    assert_eq!(
        parsed(&statement.values[1]),
        json!([{ "noteId": "note_1", "body": "Called back", "recordedByUserId": "usr_9", "recordedAt": AT }])
    );
    assert_eq!(statement.values[2], s(AT));
    assert_eq!(statement.values[3], s(r#"[{"noteId":"note_1"}]"#));
    // Undefined members are left out and null ones kept; a note without an
    // id matches every non-empty list, on both sides.
    let statement = planned(
        OPERATOR_NOTE_RECORDED,
        json!({ "feedbackId": "pfb_1", "body": null, "recordedAt": AT }),
    );
    assert_eq!(
        parsed(&statement.values[1]),
        json!([{ "body": null, "recordedAt": AT }])
    );
    assert_eq!(statement.values[3], s("[{}]"));
}

#[test]
fn unported_binds_and_payloads_stall_and_other_facts_pass() {
    let mut data = submitted();
    data["topic"] = json!(["a"]);
    assert_eq!(plan(&fact(SUBMITTED, data)), Err(Stop::ArrayBind("topic")));
    assert_eq!(
        plan(&fact(REVIEWED, json!({ "feedbackId": { "id": 1 } }))),
        Err(Stop::ObjectBind("feedbackId"))
    );
    assert_eq!(plan(&fact(ARCHIVED, json!([1]))), Err(Stop::Data));
    assert_eq!(plan(&fact(ARCHIVED, json!("x"))), Err(Stop::Data));
    assert_eq!(
        plan(&fact("platform-operations.account-appeal.filed", json!(1))),
        Ok(None)
    );
}

/// The services wrap this projection's handlers for the Operations Attention
/// queue: after each handled fact, a summary patch naming only the source on
/// the queue's one topic, which the topic policy admits alone.
#[test]
fn every_fact_invalidates_the_operations_attention_queue() {
    assert_eq!(
        invalidation(),
        json!({
            "kind": "projection.patch",
            "context": "platform-operations",
            "projection": "experience-platform-feedback-projection",
            "topics": ["platform-operations:admin:operations-attention"],
            "changes": [{
                "op": "summary",
                "entity": "platformOperations.operationsAttention",
                "id": "platform-feedback-unreviewed",
                "value": { "source": "platform-feedback-unreviewed" },
            }],
        })
    );
    assert!(attention_topic(ATTENTION_TOPIC));
    for other in [
        "platform-operations:admin:other",
        "catalog:admin:blueprints",
        "",
    ] {
        assert!(!attention_topic(other), "{other}");
    }
    let wrapper =
        include_str!("../../../../../support/runtime-support/operations-attention-realtime.ts")
            .replace("\r\n", "\n");
    let invalidating =
        include_str!("../../../../operations-attention-queue/api/realtime-invalidation.ts")
            .replace("\r\n", "\n");
    let topics = include_str!("../../../../operations-attention-queue/api/realtime-topics.ts");
    assert!(topics.contains(&format!(
        "export const OPERATIONS_ATTENTION_REALTIME_TOPIC = \"{ATTENTION_TOPIC}\";"
    )));
    assert!(topics.contains(
        "match: (topic) => (topic === OPERATIONS_ATTENTION_REALTIME_TOPIC ? { family: \"admin\" } : null),"
    ));
    let services = include_str!("../../../../../support/runtime-support/services.ts");
    assert!(services.contains(&format!(
        "...publishOperationsAttentionChanges(platformFeedback.projectors, db, \"{ATTENTION_SOURCE}\"),"
    )));
    assert_eq!(
        [
            (wrapper.len(), fnv(&wrapper)),
            (invalidating.len(), fnv(&invalidating))
        ],
        [(1979, 0x3652_7989_ec56_aa8b), (2522, 0x37d9_caad_e82c_c791)],
        "the attention invalidation changed: revisit the port"
    );
}

/// The replay is the incumbent subscription as Platform Operations' worker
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

/// Platform Operations declares a replay-only group over the two tables, with
/// no revision or manifest subscription of its own, read from itself. The
/// handler set is the feedback runtime's own, over the context's pool.
#[test]
fn the_context_declares_the_replay_only_group() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("optionalSourceContextNames").is_none());
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert!(
        context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|g| g["projectionName"] != json!(PROJECTION))
    );
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "experience-platform-feedback-projection",
        handlers: buildPlatformFeedbackProjectionHandlers(deps.db),
        streamPrefixes: ["platform-operations."],
      }),"#
    ));
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every statement is the incumbent's text. The whole handler file is pinned
/// too, so a change to any statement or bind fails until the port is
/// revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    for (sql, _) in STATEMENTS {
        assert!(projection.contains(&format!("`{sql}`,\n")), "{sql}");
    }
    assert_eq!(
        (projection.len(), fnv(&projection)),
        (INCUMBENT_LENGTH, INCUMBENT_FNV),
        "projection.ts changed: revisit the port"
    );
}
