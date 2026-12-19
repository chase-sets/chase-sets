use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.consent-con_1".into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: "2026-11-30T00:00:00.000Z".into(),
        trace_id: None,
    }
}

fn planned(group: Group, kind: &str, payload: Value) -> Statement {
    match plan(group, &fact(kind, payload)) {
        Ok(Some(statement)) => statement,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

const GROUPS: [(Replay, &[&str], &str); 2] = [
    (CONSENT_REPLAY, CONSENT_TABLES, CONSENT_TRUNCATE),
    (CURRENT_REPLAY, CURRENT_TABLES, CURRENT_TRUNCATE),
];

#[test]
fn the_replays_name_the_incumbent_groups() {
    for (replay, _, _) in GROUPS {
        assert!(replay.valid());
        assert_eq!(
            replay.checkpoint,
            format!("{}:identity:v1", replay.projection)
        );
        assert_eq!(
            replay.lease,
            format!("projection-group:identity.{}", replay.projection)
        );
        assert_eq!(
            replay.subscription,
            format!("identity.{}", replay.projection)
        );
    }
    assert_eq!(CONSENT_REPLAY.projection, CONSENT_PROJECTION);
    assert_eq!(CURRENT_REPLAY.projection, CURRENT_PROJECTION);
}

/// Each replay is the incumbent subscription as Identity's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replays_match_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
    ))
    .unwrap();
    for (replay, _, _) in GROUPS {
        let found: Vec<&Value> = contract["runners"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|s| s["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(found.len(), 1);
        let s = found[0];
        assert_eq!(s["subscriptionName"], json!(replay.subscription));
        assert_eq!(s["handlerKind"], json!("projection"));
        assert_eq!(s["sourceContextName"], json!(replay.source));
        assert_eq!(s["targetContextName"], json!(replay.target));
        assert_eq!(s["subscriptionVersion"], json!(replay.version));
        assert_eq!(s["checkpointKey"], json!(replay.checkpoint));
        assert_eq!(s["errorPolicy"], json!("strict-per-stream"));
        assert_eq!(
            s["checkpointBatchSize"],
            json!(replay.checkpoint_stride.get())
        );
        assert!(matches!(replay.cascades, Cascades::Disabled));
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
}

/// Identity declares a truncating group over each one table, with no
/// revision of its own; the handler sets are the consent runtime's own, built
/// with the default types, prefixes and batch sizes.
#[test]
fn the_context_declares_the_resets_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    for (replay, tables, truncate) in GROUPS {
        let groups: Vec<&Value> = context["projectionGroups"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|g| g["projectionName"] == json!(replay.projection))
            .collect();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
        assert_eq!(groups[0]["ownedTables"], json!(tables));
        assert_eq!(groups[0]["sourceContextNames"], json!([replay.source]));
        assert!(groups[0].get("projectionRevision").is_none());
        assert_eq!(replay.revision, 1);
        assert_eq!(truncate, format!("TRUNCATE TABLE {}", tables.join(", ")));
    }
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"    projectors: [
      createProjectionHandlerSet({
        projectionName: "identity-consent-projection",
        handlers: buildConsentProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: "identity-consent-current-state-projection",
        handlers: buildConsentCurrentStateProjectionHandlers(deps.db),
      }),
    ],"#
    ));
}

/// Every statement and the normalization are the incumbent's text.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    assert_eq!(incumbent.matches("db.query").count(), 4);
    for sql in [
        CONSENT_RECORDED_SQL,
        CONSENT_WITHDRAWN_SQL,
        CURRENT_RECORDED_SQL,
        CURRENT_WITHDRAWN_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    for text in [
        &format!("const LEGACY_CONSENT_POLICY_KEY = \"{LEGACY_POLICY_KEY}\";"),
        &format!("const LEGACY_CONSENT_POLICY_VERSION = \"{LEGACY_POLICY_VERSION}\";"),
        &format!("const LEGACY_CONSENT_RECORDED_AT = \"{LEGACY_RECORDED_AT}\";"),
        "        [\n          fact.consentId,\n          fact.subjectType,\n          fact.userId,\n          fact.accountId,\n          fact.policyKey,\n          fact.policyVersion,\n          recordedAt,\n          updatedAt,\n        ],\n",
        "        [consentId, withdrawnAt, updatedAt],\n",
        "        [\n          fact.subjectType,\n          fact.subjectId,\n          fact.policyKey,\n          fact.consentId,\n          withdrawnAt,\n          event.globalPosition,\n          updatedAt,\n        ],\n",
        "        status: \"recorded\",\n        recordedAt,\n        withdrawnAt: null,\n        globalPosition: event.globalPosition,\n        updatedAt,\n",
        "    [\n      state.subjectType,\n      state.subjectId,\n      state.userId,\n      state.accountId,\n      state.policyKey,\n      state.consentId,\n      state.policyVersion,\n      state.status,\n      state.recordedAt,\n      state.withdrawnAt,\n      state.globalPosition,\n      state.updatedAt,\n    ],\n",
        "      const consentId = requireConsentProjectionString(data.consentId, \"Consent withdrawal requires a consent id.\");\n      const withdrawnAt = consentEventTime(event, \"withdrawnAt\", LEGACY_CONSENT_RECORDED_AT);\n",
        "  return typeof value === \"string\" && value.trim() ? value : null;\n",
        "    normalizeConsentProjectionOptionalString(data[dataField]) ??\n    normalizeConsentProjectionOptionalString(event.timing.recordedAt) ??\n    normalizeConsentProjectionOptionalString(event.timing.occurredAt) ??\n    fallback\n",
        "  if (subjectType === \"user\" || subjectType === \"account\") {\n    return subjectType;\n  }\n  if (subject.userId) {\n    return \"user\";\n  }\n  if (subject.accountId) {\n    return \"account\";\n  }\n  throw new Error(\"Consent projection requires a subject type.\");\n",
        "    subjectType === \"user\" ? userId : accountId,\n",
        "    policyKey: normalizeConsentProjectionOptionalString(data.policyKey) ?? LEGACY_CONSENT_POLICY_KEY,\n    policyVersion: normalizeConsentProjectionOptionalString(data.policyVersion) ?? LEGACY_CONSENT_POLICY_VERSION,\n",
    ] {
        assert_eq!(incumbent.matches(text).count(), 1, "{text}");
    }
    // Recordings in both groups and the current-state withdrawal normalize
    // the whole fact; the consent withdrawal reads only the consent id.
    assert_eq!(
        incumbent
            .matches("const fact = normalizeConsentProjectionFact(event.data);")
            .count(),
        3
    );
    assert_eq!(
        incumbent
            .matches("const updatedAt = normalizeConsentProjectionOptionalString(event.timing.recordedAt) ?? ")
            .count(),
        4
    );
}

fn recorded() -> Value {
    json!({
        "consentId": "con_1",
        "subjectType": "user",
        "userId": "usr_1",
        "accountId": "acc_1",
        "policyKey": "terms-of-service",
        "policyVersion": "2026-11",
        "recordedAt": "2026-11-29T00:00:00.000Z"
    })
}

#[test]
fn a_recording_writes_each_group() {
    assert_eq!(
        planned(Group::Consent, RECORDED, recorded()),
        Statement {
            sql: CONSENT_RECORDED_SQL,
            values: vec![
                s("con_1"),
                s("user"),
                s("usr_1"),
                s("acc_1"),
                s("terms-of-service"),
                s("2026-11"),
                s("2026-11-29T00:00:00.000Z"),
                s(AT),
            ],
        }
    );
    assert_eq!(
        planned(Group::CurrentState, RECORDED, recorded()),
        Statement {
            sql: CURRENT_RECORDED_SQL,
            values: vec![
                s("user"),
                s("usr_1"),
                s("usr_1"),
                s("acc_1"),
                s("terms-of-service"),
                s("con_1"),
                s("2026-11"),
                s("recorded"),
                s("2026-11-29T00:00:00.000Z"),
                None,
                s("9"),
                s(AT),
            ],
        }
    );
}

#[test]
fn a_withdrawal_writes_each_group() {
    let mut data = recorded();
    data["withdrawnAt"] = json!("2026-12-02T00:00:00.000Z");
    assert_eq!(
        planned(Group::Consent, WITHDRAWN, data.clone()),
        Statement {
            sql: CONSENT_WITHDRAWN_SQL,
            values: vec![s("con_1"), s("2026-12-02T00:00:00.000Z"), s(AT)],
        }
    );
    assert_eq!(
        planned(Group::CurrentState, WITHDRAWN, data),
        Statement {
            sql: CURRENT_WITHDRAWN_SQL,
            values: vec![
                s("user"),
                s("usr_1"),
                s("terms-of-service"),
                s("con_1"),
                s("2026-12-02T00:00:00.000Z"),
                s("9"),
                s(AT),
            ],
        }
    );
    // The consent withdrawal needs only the consent id.
    assert!(matches!(
        plan(
            Group::Consent,
            &fact(WITHDRAWN, json!({"consentId": "con_1"}))
        ),
        Ok(Some(_))
    ));
}

/// Blank strings (by JavaScript's trim) and other types are absent; a legacy
/// fact takes the legacy policy and the fact's own times.
#[test]
fn normalization_follows_the_incumbent() {
    let data = json!({
        "consentId": "con_1",
        "accountId": "acc_1",
        "userId": " \u{feff}\u{a0}",
        "policyKey": 7,
        "policyVersion": "\u{85}",
        "recordedAt": "\t"
    });
    let values = planned(Group::Consent, RECORDED, data).values;
    assert_eq!(values[1], s("account"));
    assert_eq!(values[2], None);
    assert_eq!(values[4], s(LEGACY_POLICY_KEY));
    // NEL is not JavaScript whitespace, so it stays.
    assert_eq!(values[5], s("\u{85}"));
    assert_eq!(values[6], s(AT));
    // A given subject type wins over the ids present.
    let mut data = recorded();
    data["subjectType"] = json!("account");
    assert_eq!(
        planned(Group::CurrentState, RECORDED, data).values[1],
        s("acc_1")
    );
    // Without a recorded time the fact's occurred time, then the legacy time.
    let mut row = fact(RECORDED, json!({"consentId": "con_1", "userId": "usr_1"}));
    row.recorded_at = "  ".into();
    let values = plan(Group::Consent, &row).unwrap().unwrap().values;
    assert_eq!(values[6], s("2026-11-30T00:00:00.000Z"));
    assert_eq!(values[7], s("2026-11-30T00:00:00.000Z"));
    row.occurred_at = String::new();
    let values = plan(Group::Consent, &row).unwrap().unwrap().values;
    assert_eq!(values[6], s(LEGACY_RECORDED_AT));
    assert_eq!(values[7], s(LEGACY_RECORDED_AT));
}

#[test]
fn missing_identities_poison_in_the_incumbent_order() {
    for group in [Group::Consent, Group::CurrentState] {
        assert_eq!(
            plan(
                group,
                &fact(RECORDED, json!({"consentId": " ", "subjectType": 1}))
            ),
            Err(Stop::Poison("consentId"))
        );
        assert_eq!(
            plan(
                group,
                &fact(
                    RECORDED,
                    json!({"consentId": "con_1", "subjectType": "users"})
                )
            ),
            Err(Stop::Poison("subjectType"))
        );
        assert_eq!(
            plan(
                group,
                &fact(
                    RECORDED,
                    json!({"consentId": "con_1", "subjectType": "account", "userId": "usr_1"})
                )
            ),
            Err(Stop::Poison("subjectId"))
        );
    }
    assert_eq!(
        plan(Group::Consent, &fact(WITHDRAWN, json!({"consentId": ""}))),
        Err(Stop::Poison("consentId"))
    );
    assert_eq!(
        plan(
            Group::CurrentState,
            &fact(WITHDRAWN, json!({"consentId": "con_1"}))
        ),
        Err(Stop::Poison("subjectType"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for group in [Group::Consent, Group::CurrentState] {
        for kind in EVENT_TYPES {
            for payload in [json!("text"), json!([1]), Value::Null] {
                assert_eq!(plan(group, &fact(kind, payload)), Err(Stop::Data), "{kind}");
            }
        }
        assert_eq!(
            plan(group, &fact("identity.consent.viewed", json!("text"))),
            Ok(None)
        );
    }
}
