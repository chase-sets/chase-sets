use super::*;
use serde_json::json;

const INCUMBENT_LENGTH: usize = 9012;
const INCUMBENT_FNV: u64 = 0x9a60_ff52_2a23_03ba;

const AT: &str = "2026-12-01T00:00:00.000Z";
const ACTED: &str = "2026-11-30T12:00:00.000Z";
const STREAM: &str = "customer-feedback.csat-invitation-abc";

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

fn values(kind: &str, payload: Value) -> Vec<Option<String>> {
    let statement = plan(&fact(kind, payload)).unwrap().unwrap();
    assert_eq!(statement.sql, UPSERT_SQL);
    assert_eq!(statement.values.len(), PLACEHOLDERS);
    assert_eq!(statement.values[14..], [s("9"), s(AT)]);
    statement.values
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn survey() -> Value {
    json!({ "surveyKind": "transactional", "surveyVersion": "v2", "questionVersion": "q3" })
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
    let highest = (1..=30)
        .filter(|n| UPSERT_SQL.contains(&format!("${n}")))
        .max();
    assert_eq!(highest, Some(PLACEHOLDERS));
}

#[test]
fn each_fact_type_binds_its_patch() {
    assert_eq!(
        values(
            ELIGIBLE,
            json!({
                "invitationId": "inv_1",
                "surveyVersion": survey(),
                "provenance": { "outcomeCode": "order-delivered", "samplingCohortKey": "c1" },
                "subjectKind": "buyer",
                "eligibleAt": ACTED,
            })
        ),
        [
            s("inv_1"),
            s("transactional"),
            s("v2"),
            s("q3"),
            s("order-delivered"),
            s("buyer"),
            s("c1"),
            s(ACTED),
            None,
            None,
            None,
            None,
            None,
            None,
            s("9"),
            s(AT),
        ]
    );
    let issued = values(
        ISSUED,
        json!({
            "invitationId": "inv_1",
            "surveyVersion": survey(),
            "provenance": { "outcomeCode": "order-delivered", "samplingCohortKey": "ignored" },
            "subjectKind": "seller",
            "samplingDecision": { "cohortKey": "c2" },
            "issuedAt": ACTED,
        }),
    );
    assert_eq!(
        issued[4..9],
        [s("order-delivered"), s("seller"), s("c2"), None, s(ACTED)]
    );
    for (kind, key, at) in [
        (PRESENTED, "presentedAt", 9),
        (DISMISSED, "dismissedAt", 10),
        (EXPIRED, "expiredAt", 11),
    ] {
        let mut payload = json!({ "invitationId": "inv_1", "surveyVersion": survey() });
        payload[key] = json!(ACTED);
        let bound = values(kind, payload);
        // Only the type's own time; the patch leaves the rest null.
        let mut expected = vec![s("inv_1")];
        expected.extend(std::iter::repeat_n(None, 13));
        expected[at] = s(ACTED);
        expected.extend([s("9"), s(AT)]);
        assert_eq!(bound, expected, "{kind}");
    }
    let submitted = values(
        SUBMITTED,
        json!({ "invitationId": "inv_1", "surveyVersion": survey(), "submittedAt": ACTED, "rating": 4, "comment": "ok" }),
    );
    assert_eq!(submitted[1..4], [s("transactional"), s("v2"), s("q3")]);
    assert_eq!(submitted[4..7], [None, None, None]);
    assert_eq!(submitted[12..14], [s(ACTED), s("4")]);
}

#[test]
fn optional_chains_nullish_members_and_throws_read_as_javascript_does() {
    // `surveyVersion?.surveyKind ?? null`: a missing, null or primitive
    // survey version binds null.
    for version in [json!(null), json!("v2"), json!(3), json!([1])] {
        let bound = values(
            SUBMITTED,
            json!({ "invitationId": "inv_1", "surveyVersion": version }),
        );
        assert_eq!(bound[1..4], [None, None, None], "{version}");
    }
    assert_eq!(
        values(SUBMITTED, json!({ "invitationId": "inv_1" }))[1..4],
        [None, None, None]
    );
    // A primitive provenance reads each member as undefined.
    let bound = values(
        ELIGIBLE,
        json!({ "invitationId": "inv_1", "provenance": "x", "rating": 5 }),
    );
    assert_eq!(bound[4..7], [None, None, None]);
    // A numeric id binds through `String`, a boolean too.
    assert_eq!(
        values(PRESENTED, json!({ "invitationId": 7, "presentedAt": true }))[..1],
        [s("7")]
    );
    assert_eq!(
        values(PRESENTED, json!({ "invitationId": 7, "presentedAt": true }))[9],
        s("true")
    );
    // A missing or null provenance or sampling decision throws, before any
    // refused bind.
    let stop = |kind: &str, payload: Value| plan(&fact(kind, payload)).unwrap_err();
    assert_eq!(
        stop(ELIGIBLE, json!({ "invitationId": ["x"] })),
        Stop::Poison
    );
    assert_eq!(
        stop(
            ELIGIBLE,
            json!({ "invitationId": "inv_1", "provenance": null })
        ),
        Stop::Poison
    );
    assert_eq!(
        stop(
            ISSUED,
            json!({ "invitationId": "inv_1", "provenance": {}, "samplingDecision": null })
        ),
        Stop::Poison
    );
    assert_eq!(
        stop(
            ISSUED,
            json!({ "invitationId": "inv_1", "samplingDecision": {} })
        ),
        Stop::Poison
    );
    // An array or object bind stalls; so does a payload that is not an object.
    assert_eq!(
        stop(PRESENTED, json!({ "invitationId": ["x"] })),
        Stop::ArrayBind("invitationId")
    );
    assert_eq!(
        stop(
            SUBMITTED,
            json!({ "invitationId": "inv_1", "surveyVersion": { "surveyKind": { "a": 1 } } })
        ),
        Stop::ObjectBind("surveyVersion")
    );
    assert_eq!(
        stop(SUBMITTED, json!({ "invitationId": "inv_1", "rating": [4] })),
        Stop::ArrayBind("rating")
    );
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("customer-feedback.invitation.revoked", json!(1))),
        Ok(None)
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
    assert_eq!(handlers, EVENT_TYPES);
}

/// `context.json` declares the group: its owned table, truncated on reset, at
/// the default revision. The handler set is the CSAT runtime's own.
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
        projectionName: "customer-feedback-csat-analytics-projection",
        handlers: buildCsatAnalyticsProjectionHandlers(deps.db),
      }),"#
    ));
}

/// FNV-1a over the text, a stable fingerprint of the incumbent file.
fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// The statement is the incumbent's template with its columns and
/// placeholders rendered, and the whole handler file is pinned, so a change
/// to the statement, the patch or a bind fails until the port is revisited.
#[test]
fn the_statement_is_the_incumbent_text() {
    let projection = include_str!("../../analytics-projection.ts").replace("\r\n", "\n");
    const COLUMNS: [&str; 16] = [
        "invitation_id",
        "survey_kind",
        "survey_version",
        "question_version",
        "outcome_code",
        "customer_role",
        "sampling_cohort",
        "eligible_at",
        "issued_at",
        "presented_at",
        "dismissed_at",
        "expired_at",
        "submitted_at",
        "rating",
        "last_global_position",
        "last_event_recorded_at",
    ];
    let declared = format!(
        "const columns = [\n{}] as const;\n",
        COLUMNS.map(|c| format!("  \"{c}\",\n")).concat()
    );
    assert!(projection.contains(&declared));
    let placeholders = (1..=COLUMNS.len())
        .map(|n| format!("${n}"))
        .collect::<Vec<_>>()
        .join(", ");
    let template = UPSERT_SQL
        .replacen(&COLUMNS.join(", "), "${columns.join(\", \")}", 1)
        .replacen(
            &placeholders,
            "${columns.map((_, index) => `$${index + 1}`).join(\", \")}",
            1,
        );
    assert_ne!(template, UPSERT_SQL);
    assert_eq!(
        projection
            .matches(&format!("      `{template}`,\n"))
            .count(),
        1
    );
    assert_eq!(
        (projection.len(), fnv(&projection)),
        (INCUMBENT_LENGTH, INCUMBENT_FNV),
        "analytics-projection.ts changed: revisit the port"
    );
}
