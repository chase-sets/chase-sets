use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "platform-policy.document-cts_1".into(),
        version: 1,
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

fn step(kind: &str, data: Value) -> Step {
    plan(&fact(kind, data)).unwrap().unwrap()
}

fn document(extra: Value) -> Value {
    let mut data = json!({
        "documentId": "cts_1",
        "policyKey": "commercial-terms.schedule.business",
        "status": "active",
        "value": { "label": "August terms" },
        "effectiveFrom": "2026-08-01T00:00:00.000Z",
        "effectiveUntil": null
    });
    for (key, value) in extra.as_object().unwrap() {
        data[key] = value.clone();
    }
    data
}

/// The upsert's binds: document, kind, label, account, status, from, until
/// and the stored fact's time.
fn upsert(values: [Option<&str>; 7]) -> Step {
    let mut values: Vec<Option<String>> = values.iter().map(|v| v.map(str::to_owned)).collect();
    values.push(s(AT));
    Step::Run(Statement {
        sql: UPSERT,
        values,
    })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:commercial-terms:v1")
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:platform-operations.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Platform Operations' worker
/// graph declares it, so a change there fails here.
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
        "streamPrefixes",
    ] {
        assert_eq!(s[unset], json!("<undefined>"), "{unset}");
    }
    assert_eq!(s["inlineApply"], json!(false));
    assert_eq!(s["eventTypes"], json!(EVENT_TYPES));
    let mut handlers: Vec<&str> = s["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    handlers.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(handlers, types);
}

/// Platform Operations declares a replay-only group over the one table, with
/// no revision of its own, read from Commercial Terms when it is mounted, and
/// registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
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
    assert_eq!(
        groups[0]["optionalSourceContextNames"],
        json!([REPLAY.source])
    );
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(true));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["sourceContextMount"],
        json!("when-mounted")
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"commercial-terms.commercial-terms-effective-date-attention-projection\": () =>\n          buildCommercialTermsEffectiveDateAttentionProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's projection file, byte for byte: the statement, its binds
/// and how the kind, label and account are derived.
#[test]
fn the_handlers_are_the_incumbent_text() {
    assert_eq!(
        include_str!("../../projection.ts"),
        format!(
            "import type {{ ProjectorHandlerMap }} from \"@chase-sets/event-core/projector\";\nimport type {{ PgQueryable }} from \"@chase-sets/event-core-postgres\";\n\ntype CommercialTermsPolicyPayload = Readonly<{{\n  documentId: string;\n  policyKey: string;\n  status: string;\n  value: unknown;\n  effectiveFrom: string;\n  effectiveUntil: string | null;\n}}>;\n\nfunction recordValue(value: unknown): Readonly<Record<string, unknown>> {{\n  return value && typeof value === \"object\" && !Array.isArray(value) ? (value as Record<string, unknown>) : {{}};\n}}\n\nfunction documentKind(policyKey: string): \"schedule\" | \"agreement\" | null {{\n  if (policyKey.startsWith(\"commercial-terms.schedule.\")) return \"schedule\";\n  if (policyKey.startsWith(\"commercial-terms.agreement.\")) return \"agreement\";\n  return null;\n}}\n\nasync function projectCommercialTermsPolicy(db: PgQueryable, data: CommercialTermsPolicyPayload, recordedAt: string) {{\n  const kind = documentKind(data.policyKey);\n  if (!kind) return;\n\n  const value = recordValue(data.value);\n  const label = typeof value.label === \"string\" && value.label.trim() ? value.label.trim() : data.documentId;\n  const accountId = kind === \"agreement\" && typeof value.accountId === \"string\" ? value.accountId : null;\n\n  await db.query(\n    `{UPSERT}`,\n    [data.documentId, kind, label, accountId, data.status, data.effectiveFrom, data.effectiveUntil, recordedAt],\n  );\n}}\n\nexport function buildCommercialTermsEffectiveDateAttentionProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {{\n  return {{\n    \"platform-policy.document.created\": (event) =>\n      projectCommercialTermsPolicy(db, event.data as CommercialTermsPolicyPayload, event.timing.recordedAt),\n    \"platform-policy.document.revised\": (event) =>\n      projectCommercialTermsPolicy(db, event.data as CommercialTermsPolicyPayload, event.timing.recordedAt),\n  }};\n}}\n"
        )
    );
}

#[test]
fn a_schedule_or_agreement_upserts_its_attention_page() {
    assert_eq!(
        step(
            CREATED,
            document(json!({ "value": { "label": " August terms\u{a0}", "accountId": "acc_1" } }))
        ),
        upsert([
            Some("cts_1"),
            Some("schedule"),
            Some("August terms"),
            None,
            Some("active"),
            Some("2026-08-01T00:00:00.000Z"),
            None
        ])
    );
    assert_eq!(
        step(
            REVISED,
            document(json!({
                "documentId": "cag_1",
                "policyKey": "commercial-terms.agreement.acc_1",
                "value": { "accountId": "acc_1" },
                "effectiveUntil": "2026-09-01T00:00:00Z",
                "status": 3
            }))
        ),
        upsert([
            Some("cag_1"),
            Some("agreement"),
            Some("cag_1"),
            Some("acc_1"),
            Some("3"),
            Some("2026-08-01T00:00:00.000Z"),
            Some("2026-09-01T00:00:00Z")
        ])
    );
}

#[test]
fn the_label_and_account_fall_back_as_the_incumbent_does() {
    let label = |value: Value| match step(CREATED, document(json!({ "value": value }))) {
        Step::Run(statement) => statement.values[2].clone(),
        other => panic!("{other:?}"),
    };
    for value in [
        json!(null),
        json!([{ "label": "x" }]),
        json!("label"),
        json!({ "label": " \n" }),
        json!({ "label": 5 }),
        json!({}),
    ] {
        assert_eq!(label(value.clone()), s("cts_1"), "{value}");
    }
    // The fallback is the document id as bound: a number's text, or NULL.
    assert_eq!(
        step(CREATED, document(json!({ "documentId": 7, "value": null }))),
        upsert([
            Some("7"),
            Some("schedule"),
            Some("7"),
            None,
            Some("active"),
            Some("2026-08-01T00:00:00.000Z"),
            None
        ])
    );
    assert_eq!(
        step(
            CREATED,
            document(json!({ "documentId": null, "value": { "label": "L" } }))
        ),
        upsert([
            None,
            Some("schedule"),
            Some("L"),
            None,
            Some("active"),
            Some("2026-08-01T00:00:00.000Z"),
            None
        ])
    );
    // Only an agreement's string account is kept.
    let account = |key: &str, id: Value| match step(
        CREATED,
        document(json!({ "policyKey": key, "value": { "accountId": id } })),
    ) {
        Step::Run(statement) => statement.values[3].clone(),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        account("commercial-terms.agreement.a", json!("acc_1")),
        s("acc_1")
    );
    assert_eq!(account("commercial-terms.agreement.a", json!(7)), None);
    assert_eq!(account("commercial-terms.schedule.a", json!("acc_1")), None);
}

#[test]
fn other_policies_are_skipped_and_a_missing_key_throws() {
    for key in [
        "platform.fees",
        "commercial-terms.schedule",
        "Commercial-terms.schedule.x",
        "",
    ] {
        assert_eq!(
            step(CREATED, document(json!({ "policyKey": key }))),
            Step::Skip,
            "{key}"
        );
    }
    for key in [
        json!(null),
        json!(5),
        json!(["commercial-terms.schedule.x"]),
        json!({}),
    ] {
        assert_eq!(
            step(
                REVISED,
                document(json!({ "policyKey": key, "documentId": ["x"] }))
            ),
            Step::Throw("policyKey")
        );
    }
    let mut missing = document(json!({}));
    missing.as_object_mut().unwrap().remove("policyKey");
    assert_eq!(step(CREATED, missing), Step::Throw("policyKey"));
}

#[test]
fn an_array_or_object_bind_stalls_where_node_would_send_it() {
    assert_eq!(
        step(CREATED, document(json!({ "documentId": ["x"] }))),
        Step::Stall("documentId")
    );
    assert_eq!(
        step(
            CREATED,
            document(json!({ "documentId": { "a": 1 }, "value": null }))
        ),
        Step::Stall("documentId")
    );
    assert_eq!(
        step(CREATED, document(json!({ "status": ["active"] }))),
        Step::Stall("status")
    );
    assert_eq!(
        step(CREATED, document(json!({ "effectiveFrom": {} }))),
        Step::Stall("effectiveFrom")
    );
    assert_eq!(
        step(CREATED, document(json!({ "effectiveUntil": [] }))),
        Step::Stall("effectiveUntil")
    );
    // A skipped policy binds nothing.
    assert_eq!(
        step(
            CREATED,
            document(json!({ "policyKey": "other", "status": [] }))
        ),
        Step::Skip
    );
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "platform-policy.document.retired",
        "commercial-terms.agreement.created",
    ] {
        assert_eq!(plan(&fact(kind, json!(1))), Ok(None));
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(plan(&fact(kind, payload)), Err(NotAnObject));
        }
    }
}
