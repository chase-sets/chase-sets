use super::*;
use crate::policy::{
    ACTIVE_SQL, Candidate, DEFAULT_STRUCTURAL_AUDIT_DAYS, Outcome, decode, resolve,
};
use serde_json::json;

const INCUMBENT_LENGTH: usize = 11731;
const INCUMBENT_FNV: u64 = 0x7c2f_269e_323e_fbd8;
const POLICY_LENGTH: usize = 6281;
const POLICY_FNV: u64 = 0x62b5_a426_e5d3_3dd4;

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

fn planned(kind: &str, payload: Value) -> Planned {
    plan(&fact(kind, payload)).unwrap().unwrap()
}

/// The invitation statement's binds after `update`'s invitation, time and version.
fn tail(kind: &str, payload: Value) -> Vec<Option<String>> {
    let planned = planned(kind, payload);
    assert_eq!(planned.invitation.values[..3], [s("inv_1"), s(AT), s("4")]);
    planned.invitation.values[3..].to_vec()
}

fn parsed(text: &Option<String>) -> Value {
    serde_json::from_str(text.as_deref().unwrap()).unwrap()
}

fn s(text: &str) -> Option<String> {
    Some(text.into())
}

fn base(extra: Value) -> Value {
    let mut data = json!({ "invitationId": "inv_1" });
    data.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    data
}

fn eligible() -> Value {
    base(json!({
        "surveyVersion": { "surveyKind": "transactional", "surveyVersion": "v2", "questionVersion": "q3" },
        "provenance": {
            "outcomeCode": "order-delivered",
            "sourceContext": "fulfillment",
            "subject": { "entityType": "order", "entityId": "ord_1" },
            "outcomeOccurredAt": ACTED,
            "outcomeIdempotencyKey": "out_1",
            "correlationId": null,
        },
        "subjectAccountId": "acc_1",
        "subjectKind": "buyer",
        "eligibleAt": ACTED,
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
        EXPIRED_SQL,
        "UPDATE customer_feedback_csat_invitations\n     SET state = 'expired', expired_at = $4, updated_at = $2, last_stream_version = $3\n     WHERE invitation_id = $1\n       AND last_stream_version < $3"
    );
}

#[test]
fn an_eligible_invitation_inserts_its_provenance() {
    let planned = planned(ELIGIBLE, eligible());
    assert_eq!(planned.audit, None);
    assert_eq!(planned.invitation.sql, ELIGIBLE_SQL);
    assert_eq!(
        planned.invitation.values,
        [
            s("inv_1"),
            s(STREAM),
            s("transactional"),
            s("v2"),
            s("q3"),
            s("order-delivered"),
            s("fulfillment"),
            s("order"),
            s("ord_1"),
            s(ACTED),
            s("out_1"),
            None,
            s("acc_1"),
            s("buyer"),
            s(ACTED),
            s(AT),
            s("4"),
        ]
    );
}

#[test]
fn a_missing_nested_object_throws_before_any_bind() {
    for (key, value) in [
        ("surveyVersion", Value::Null),
        ("provenance", json!({ "outcomeCode": "x" })),
    ] {
        let mut data = eligible();
        if key == "provenance" {
            data["provenance"] = value;
        } else {
            data.as_object_mut().unwrap().remove(key);
        }
        data["invitationId"] = json!(["refused", "bind"]);
        assert_eq!(plan(&fact(ELIGIBLE, data)), Err(Stop::Poison), "{key}");
    }
    // A primitive reads every member as undefined.
    let mut data = eligible();
    data["surveyVersion"] = json!("v");
    assert_eq!(
        planned(ELIGIBLE, data).invitation.values[2..5],
        [None, None, None]
    );
    // So does a suppression's primitive decision; a missing one throws.
    assert_eq!(
        tail(
            SUPPRESSED,
            base(json!({ "samplingDecision": 7, "suppressedAt": AT }))
        ),
        [s("7"), None, None, s(AT)]
    );
    assert_eq!(
        plan(&fact(SUPPRESSED, base(json!({ "diagnostic": {} })))),
        Err(Stop::Poison)
    );
}

#[test]
fn each_update_binds_its_members() {
    // The jsonb columns keep no member order, so the text is compared parsed.
    let issued = tail(
        ISSUED,
        base(json!({
            "publicReference": "pub_1",
            "samplingDecision": { "sampled": true, "rate": 0.25 },
            "samplingPolicySchemaVersion": 2,
            "issuedAt": AT,
            "expiresAt": ACTED,
        })),
    );
    assert_eq!(parsed(&issued[1]), json!({ "sampled": true, "rate": 0.25 }));
    assert_eq!(
        [&issued[0], &issued[2], &issued[3], &issued[4]],
        [&s("pub_1"), &s("2"), &s(AT), &s(ACTED)]
    );
    // `JSON.stringify(undefined)` binds NULL; `null` binds its JSON text.
    assert_eq!(tail(ISSUED, base(json!({})))[1], None);
    assert_eq!(
        tail(ISSUED, base(json!({ "samplingDecision": null })))[1],
        s("null")
    );
    assert_eq!(tail(PRESENTED, base(json!({ "presentedAt": AT }))), [s(AT)]);
    assert_eq!(tail(DISMISSED, base(json!({ "dismissedAt": AT }))), [s(AT)]);
    assert_eq!(tail(EXPIRED, base(json!({ "expiredAt": AT }))), [s(AT)]);
    assert_eq!(
        tail(REVOKED, base(json!({ "revokedAt": AT, "reason": "abuse" }))),
        [s(AT), s("abuse")]
    );
    assert_eq!(
        tail(
            SUBMITTED,
            base(json!({
                "rating": 4,
                "comment": "fine",
                "followUpConsent": true,
                "followUpConsentVersion": "c1",
                "followUpConsentStatement": "ok",
                "followUpConsentAt": ACTED,
                "followUpConsentSubjectAccountId": "acc_1",
                "followUpConsentPurpose": "follow-up",
                "followUpConsentApplicability": "this-response",
                "submissionIdempotencyKey": "sub_1",
                "submittedAt": AT,
            }))
        ),
        [
            s("4"),
            s("fine"),
            s("true"),
            s("c1"),
            s("ok"),
            s(ACTED),
            s("acc_1"),
            s("follow-up"),
            s("this-response"),
            s("sub_1"),
            s(AT)
        ]
    );
    let suppressed = tail(
        SUPPRESSED,
        base(json!({
            "samplingDecision": { "policySchemaVersion": 3, "sampled": false },
            "diagnostic": { "reason": "cooldown" },
            "suppressedAt": AT,
        })),
    );
    assert_eq!(
        parsed(&suppressed[0]),
        json!({ "policySchemaVersion": 3, "sampled": false })
    );
    assert_eq!(parsed(&suppressed[2]), json!({ "reason": "cooldown" }));
    assert_eq!([&suppressed[1], &suppressed[3]], [&s("3"), &s(AT)]);
}

#[test]
fn holds_and_redactions_add_the_audit_row() {
    let placed = planned(
        HOLD_PLACED,
        base(json!({ "holdId": "h_1", "reason": "legal", "actorId": "usr_1", "placedAt": AT })),
    );
    assert_eq!(
        parsed(&placed.invitation.values[3]),
        json!({ "holdId": "h_1", "reason": "legal", "actorId": "usr_1", "placedAt": AT, "releasedAt": null })
    );
    assert_eq!(
        placed.audit.unwrap().values,
        [
            s(&format!("inv_1:hold-placed:{AT}")),
            s("inv_1"),
            s("hold-placed"),
            s("usr_1"),
            s("manage-feedback-holds"),
            None,
            s("legal"),
            s(AT),
        ]
    );
    // Undefined hold members are left out; an undefined time renders in the id.
    let sparse = planned(HOLD_PLACED, base(json!({ "reason": "legal" })));
    assert_eq!(
        parsed(&sparse.invitation.values[3]),
        json!({ "reason": "legal", "releasedAt": null })
    );
    assert_eq!(
        sparse.audit.unwrap().values[0],
        s("inv_1:hold-placed:undefined")
    );
    let released = planned(
        HOLD_RELEASED,
        base(json!({ "actorId": "usr_2", "reason": "done", "releasedAt": null })),
    );
    assert_eq!(released.invitation.values[3..], [None]);
    assert_eq!(
        released.audit.unwrap().values[..3],
        [
            s("inv_1:hold-released:null"),
            s("inv_1"),
            s("hold-released")
        ]
    );
    for (scope, content, identifiers) in [
        (json!("response-content"), "true", "false"),
        (json!("direct-identifiers"), "false", "true"),
        (json!("all"), "true", "true"),
        (Value::Null, "true", "true"),
    ] {
        let redacted = planned(
            REDACTED,
            base(
                json!({ "scope": scope, "actorId": "usr_3", "reason": "request", "redactedAt": AT }),
            ),
        );
        assert_eq!(
            redacted.invitation.values[3..],
            [s(content), s(AT), s(identifiers)]
        );
        let audit = redacted.audit.unwrap();
        assert_eq!(audit.values[4], s("redact-feedback"));
        assert_eq!(audit.values[5], scope.as_str().map(String::from));
    }
}

#[test]
fn unported_binds_and_rows_stall() {
    assert_eq!(plan(&fact(PRESENTED, json!("x"))), Err(Stop::Data));
    assert_eq!(
        plan(&fact(PRESENTED, base(json!({ "presentedAt": ["a"] })))),
        Err(Stop::ArrayBind("presentedAt"))
    );
    assert_eq!(
        plan(&fact(
            HOLD_RELEASED,
            base(json!({ "releasedAt": { "at": 1 } }))
        )),
        Err(Stop::ObjectBind("releasedAt"))
    );
    assert_eq!(
        plan(&fact("customer-feedback.case.opened", json!({}))),
        Ok(None)
    );
}

#[test]
fn the_retention_policy_decodes_like_the_incumbent() {
    let full = |audit: Value| {
        json!({
            "responseContentDays": 365,
            "directIdentifiersDays": 365,
            "invitationDiagnosticsDays": 90,
            "operatorNotesDays": 365,
            "deliveryArtifactDays": 30,
            "exportArtifactHours": 24,
            "structuralAuditDays": audit,
        })
    };
    assert_eq!(decode(&full(json!(7))), Outcome::Value(7));
    assert_eq!(decode(&full(json!(true))), Outcome::Value(1));
    assert_eq!(decode(&full(json!(10000.0))), Outcome::Value(10_000));
    for refused in [json!(0), json!(10001), json!(1.5), Value::Null, json!({})] {
        assert_eq!(decode(&full(refused.clone())), Outcome::Throw, "{refused}");
    }
    for unknown in [json!("7"), json!([7])] {
        assert_eq!(
            decode(&full(unknown.clone())),
            Outcome::Unknown,
            "{unknown}"
        );
    }
    assert_eq!(decode(&json!([])), Outcome::Throw);
    // An earlier refused field decides before a later unknown one.
    let mut first = full(json!("7"));
    first["responseContentDays"] = json!(0);
    assert_eq!(decode(&first), Outcome::Throw);

    let window = |value: Value, from: i64, until: Option<i64>| Candidate {
        value,
        from_ms: Some(from),
        until_ms: Some(until),
    };
    assert_eq!(
        resolve(&[], 50),
        Outcome::Value(DEFAULT_STRUCTURAL_AUDIT_DAYS)
    );
    let candidates = [
        window(full(json!(3)), 100, None),
        window(full(json!(2)), 10, Some(100)),
    ];
    assert_eq!(resolve(&candidates, 100), Outcome::Value(3));
    assert_eq!(resolve(&candidates, 99), Outcome::Value(2));
    assert_eq!(
        resolve(&candidates, 9),
        Outcome::Value(DEFAULT_STRUCTURAL_AUDIT_DAYS)
    );
    let unread = Candidate {
        value: full(json!(3)),
        from_ms: None,
        until_ms: Some(None),
    };
    assert_eq!(resolve(&[unread], 9), Outcome::Unknown);
}

fn fnv(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// Every statement is the incumbent's text: the insert, `update`'s template,
/// each type's assignments and the audit insert. The handler file and the
/// retention policy it decodes are pinned too, so a change to any statement,
/// bind, default or decode fails until the port is revisited.
#[test]
fn the_statements_are_the_incumbent_text() {
    let projection = include_str!("../../projection.ts").replace("\r\n", "\n");
    assert!(projection.contains(&format!("        `{ELIGIBLE_SQL}`,\n")));
    assert!(projection.contains(&format!("    `{AUDIT_SQL}`,\n")));
    let template = "    `UPDATE customer_feedback_csat_invitations\n     SET ${assignments}, updated_at = $2, last_stream_version = $3\n     WHERE invitation_id = $1\n       AND last_stream_version < $3`,\n";
    assert!(projection.contains(template));
    let head = "UPDATE customer_feedback_csat_invitations\n     SET ";
    let tail = ", updated_at = $2, last_stream_version = $3\n     WHERE invitation_id = $1\n       AND last_stream_version < $3";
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
    let policy = include_str!("../../../../privacy/domain/policy.ts").replace("\r\n", "\n");
    assert!(policy.contains(&format!("  structuralAuditDays: {},\n", "2_555")));
    assert!(policy.contains(&format!("policyKey: \"{}\",", crate::policy::POLICY_KEY)));
    assert_eq!(
        (policy.len(), fnv(&policy)),
        (POLICY_LENGTH, POLICY_FNV),
        "policy.ts changed: revisit the retention decode"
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

/// `context.json` declares the group: its two owned tables, truncated on
/// reset, at the default revision. The handler set is the CSAT runtime's own,
/// over the context's pool, and resolves the retention policy with no `at`,
/// so at the current instant.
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
    let runtime = include_str!("../../../api/runtime.ts").replace("\r\n", "\n");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "customer-feedback-csat-invitation-projection",
        handlers: buildCsatInvitationProjectionHandlers(deps.db, {
          resolveRetentionPolicy,
        }),
      }),"#
    ));
    assert!(runtime.contains(
        r#"  const resolveRetentionPolicy = async (at?: string): Promise<CustomerFeedbackRetentionPolicyValue> =>
    deps.policies
      ? (await deps.policies.resolvePolicy(customerFeedbackRetentionPolicy, at ? { at } : undefined)).value
      : customerFeedbackRetentionPolicy.defaultValue;"#
    ));
}

/// The candidates are `listActivePolicyDocuments`' rows in its order, and
/// the pick is `pickEffectiveCandidate`'s half-open window.
#[test]
fn the_policy_read_is_the_incumbent_resolver() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let queries = words(include_str!(
        "../../../../../../../infrastructure/platform-policy/queries.ts"
    ));
    let tail = "FROM platform_policy_documents WHERE policy_key = $1 AND status = 'active' ORDER BY effective_from DESC, updated_at DESC, document_id DESC";
    assert!(words(ACTIVE_SQL).ends_with(tail));
    let listed = queries
        .split(
            "export async function listActivePolicyDocuments(db: PgQueryable, policyKey: string)",
        )
        .nth(1)
        .unwrap();
    assert!(listed.split("export ").next().unwrap().contains(tail));
    let resolver = words(include_str!(
        "../../../../../../../infrastructure/platform-policy/resolver.ts"
    ));
    assert!(resolver.contains(&words(
        r#"const atMs = Date.parse(at);
  for (const candidate of candidates) {
    const fromMs = Date.parse(candidate.effectiveFrom);
    const untilMs = candidate.effectiveUntil === null ? null : Date.parse(candidate.effectiveUntil);
    if (fromMs <= atMs && (untilMs === null || atMs < untilMs)) {
      return candidate;
    }
  }"#
    )));
    // With no `at`, the resolver picks at the current instant.
    assert!(resolver.contains("const at = params.at ?? now().toISOString();"));
}
