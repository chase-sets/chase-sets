use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "auth.session-ses_1".into(),
        version: 2,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Vec<Statement> {
    match plan(&fact(kind, payload)) {
        Ok(Some(statements)) => statements,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:auth:v1"));
    assert_eq!(REPLAY.lease, format!("projection-group:auth.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Auth's worker graph declares
/// it, so a change there fails here.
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

/// Auth declares a truncating group over both tables, with no revision of
/// its own, no manifest subscription, and the sessions module's own handler
/// set.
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
    assert_eq!(groups[0]["requiredDuringBootstrap"], json!(false));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    assert!(
        context["eventSubscriptions"]
            .as_array()
            .unwrap()
            .iter()
            .all(|s| s["projectionName"] != json!(PROJECTION))
    );
    let runtime = include_str!("../../../api/runtime.ts");
    assert_eq!(runtime.matches("      createProjectionHandlerSet({\n        projectionName: \"auth-session-projection\",\n        handlers: buildSessionProjectionHandlers(deps.db),\n      }),").count(), 1);
}

/// The incumbent's handlers, the session generation and prefix they read, and
/// the helpers' text that renders them into the statements above.
#[test]
fn the_statements_are_the_incumbent_helpers_rendering() {
    let projection = include_str!("../../projection.ts");
    assert_eq!(projection.matches("export function buildSessionProjectionHandlers(db: PgQueryable): ProjectorHandlerMap {\n  return defineProjectorHandlers<\n    Pick<\n      ChaseSetsEventPayloads,\n      \"auth.session.started\" | \"auth.session.account-switched\" | \"auth.session.revoked\" | \"auth.session.expired\"\n    >\n  >({\n    \"auth.session.started\": async (event) => {\n      const { sessionId, userId, accountId, availableAccountIds, authenticationMethod, expiresAt } = event.data;\n      await upsertRow(db, {\n        table: \"identity_sessions\",\n        insertColumns: [\n          \"session_id\",\n          \"user_id\",\n          \"account_id\",\n          \"available_account_ids\",\n          \"authentication_method\",\n          \"status\",\n          \"expires_at\",\n          \"started_at\",\n          \"session_generation\",\n          \"updated_at\",\n        ],\n        conflictColumns: [\"session_id\"],\n        values: {\n          session_id: sessionId,\n          user_id: userId,\n          account_id: accountId,\n          available_account_ids: availableAccountIds,\n          authentication_method: authenticationMethod,\n          status: \"active\",\n          expires_at: expiresAt,\n          // Recorded only here, from the session's own started event, and\n          // deliberately absent from every other handler's setColumns below\n          // so account-switch/revoke/expire never overwrite it. A replay of\n          // this same started event is idempotent (same recordedAt).\n          started_at: event.timing.recordedAt,\n          // Display only, like the rest of this row. A start recorded before\n          // the Session Generation floor carries no field and projects 0; a\n          // malformed value projects 0 too, because actor resolution reads the\n          // stream (which refuses it), never this column.\n          session_generation: sessionGenerationOf(event.data) ?? 0,\n          updated_at: event.timing.recordedAt,\n        },\n        casts: { available_account_ids: \"jsonb\" },\n      });\n    },\n    \"auth.session.account-switched\": async (event) => {\n      const sessionId = extractIdFromStreamId(event.streamId, AUTH_SESSION_STREAM_PREFIX);\n      const { accountId } = event.data;\n      const values = {\n        account_id: accountId,\n        updated_at: event.timing.recordedAt,\n      };\n      const where = {\n        columns: [\"session_id\"],\n        values: { session_id: sessionId },\n      } as const;\n\n      await updateRow(db, {\n        table: \"identity_sessions\",\n        setColumns: [\"account_id\", \"updated_at\"],\n        values,\n        where,\n      });\n      await updateRow(db, {\n        table: \"identity_session_lookup\",\n        setColumns: [\"account_id\", \"updated_at\"],\n        values,\n        where,\n      });\n    },\n    \"auth.session.revoked\": async (event) => {\n      const sessionId = extractIdFromStreamId(event.streamId, AUTH_SESSION_STREAM_PREFIX);\n      await transitionStatus(db, {\n        table: \"identity_sessions\",\n        idColumn: \"session_id\",\n        id: sessionId,\n        status: \"revoked\",\n        updatedAt: event.timing.recordedAt,\n      });\n      await transitionStatus(db, {\n        table: \"identity_session_lookup\",\n        idColumn: \"session_id\",\n        id: sessionId,\n        status: \"revoked\",\n        updatedAt: event.timing.recordedAt,\n      });\n    },\n    \"auth.session.expired\": async (event) => {\n      const sessionId = extractIdFromStreamId(event.streamId, AUTH_SESSION_STREAM_PREFIX);\n      await transitionStatus(db, {\n        table: \"identity_sessions\",\n        idColumn: \"session_id\",\n        id: sessionId,\n        status: \"expired\",\n        updatedAt: event.timing.recordedAt,\n      });\n      await transitionStatus(db, {\n        table: \"identity_session_lookup\",\n        idColumn: \"session_id\",\n        id: sessionId,\n        status: \"expired\",\n        updatedAt: event.timing.recordedAt,\n      });\n    },\n  });\n}\n").count(), 1);
    let generation = include_str!("../../../domain/session-generation.ts");
    for pinned in [
        "export function isSessionGeneration(value: unknown): value is number {\n  return typeof value === \"number\" && Number.isSafeInteger(value) && value >= 0;\n}",
        "export function sessionGenerationOf(startedData: Readonly<{ sessionGeneration?: unknown }>): number | null {\n  if (!(\"sessionGeneration\" in startedData) || startedData.sessionGeneration === undefined) {\n    return 0;\n  }\n  return isSessionGeneration(startedData.sessionGeneration) ? startedData.sessionGeneration : null;\n}",
    ] {
        assert_eq!(generation.matches(pinned).count(), 1, "{pinned}");
    }
    let flow = include_str!("../../../domain/auth-flow.ts");
    assert_eq!(
        flow.matches(&format!(
            "export const AUTH_SESSION_STREAM_PREFIX = \"{SESSION_STREAM_PREFIX}\";"
        ))
        .count(),
        1
    );
    let helpers = include_str!(
        "../../../../../../../infrastructure/event-core-postgres/projection-helpers.ts"
    );
    for pinned in [
        "    `INSERT INTO ${table} (${insertColumns.join(\", \")}) VALUES (${placeholders.join(\", \")}) ON CONFLICT (${conflict}) ${conflictAction}${returning}`,",
        "    (input.updateColumns ?? insertColumns.filter((column) => !conflictColumns.includes(column))) as readonly string[],",
        "      : `DO UPDATE SET ${updateColumns.map((column) => `${column} = EXCLUDED.${column}`).join(\", \")}${",
        "    `UPDATE ${table} SET ${setAssignments.join(\", \")} WHERE ${where}${returning}`,\n    [...setValues, ...whereValues],",
        "  return cast ? `$${index}::${cast}` : `$${index}`;",
        "  return cast === \"jsonb\" ? JSON.stringify(value) : value;",
        "    setColumns: [statusColumn, updatedAtColumn],\n    values: {\n      [statusColumn]: input.status,\n      [updatedAtColumn]: input.updatedAt,\n    },\n    where: {\n      columns: [input.idColumn],\n      values: { [input.idColumn]: input.id },\n    },",
    ] {
        assert_eq!(helpers.matches(pinned).count(), 1, "{pinned}");
    }
}

#[test]
fn a_start_upserts_the_session_with_its_members_status_and_times() {
    assert_eq!(
        planned(
            STARTED,
            json!({
                "sessionId": "ses_2",
                "userId": "usr_1",
                "accountId": "acc_1",
                "availableAccountIds": ["acc_1", "acc_2"],
                "authenticationMethod": "password",
                "expiresAt": "2026-12-31T00:00:00.000Z",
                "sessionGeneration": 3,
            })
        ),
        vec![Statement {
            sql: STARTED_SQL,
            values: vec![
                s("ses_2"),
                s("usr_1"),
                s("acc_1"),
                s(r#"["acc_1","acc_2"]"#),
                s("password"),
                s("active"),
                s("2026-12-31T00:00:00.000Z"),
                s(AT),
                s("3"),
                s(AT),
            ],
        }]
    );
    // A start reads no stream id; absent members bind NULL and scalars their text.
    let mut row = fact(
        STARTED,
        json!({ "userId": 7, "authenticationMethod": true }),
    );
    row.stream = "auth.other-1".into();
    assert_eq!(
        plan(&row).unwrap().unwrap()[0].values,
        vec![
            None,
            s("7"),
            None,
            None,
            s("true"),
            s("active"),
            None,
            s(AT),
            s("0"),
            s(AT)
        ]
    );
}

/// `JSON.stringify` for the jsonb cast: any value, a JSON null included.
#[test]
fn the_available_accounts_bind_their_json_text() {
    for (value, text) in [
        (json!(null), "null"),
        (json!([]), "[]"),
        (json!("acc"), r#""acc""#),
        (json!([1.0, 1e21, "x\u{1}"]), r#"[1,1e+21,"x\u0001"]"#),
        (json!({"b": [true]}), r#"{"b":[true]}"#),
    ] {
        assert_eq!(jsonb(Some(&value)), s(text), "{value}");
    }
    assert_eq!(jsonb(None), None);
}

/// `sessionGenerationOf(event.data) ?? 0`.
#[test]
fn the_session_generation_is_a_safe_non_negative_integer_or_zero() {
    for (value, text) in [
        (Some(json!(0)), "0"),
        (Some(json!(-0.0)), "0"),
        (Some(json!(2.0)), "2"),
        (Some(json!(9_007_199_254_740_991_u64)), "9007199254740991"),
        (Some(json!(9_007_199_254_740_993_u64)), "0"),
        (Some(json!(3_000_000_000_u64)), "3000000000"),
        (Some(json!(-1)), "0"),
        (Some(json!(1.5)), "0"),
        (Some(json!("2")), "0"),
        (Some(json!(null)), "0"),
        (Some(json!([2])), "0"),
        (None, "0"),
    ] {
        assert_eq!(session_generation(value.as_ref()), text, "{value:?}");
    }
}

#[test]
fn an_account_switch_updates_both_tables_for_the_stream_session() {
    let values = vec![s("acc_9"), s(AT), s("ses_1")];
    assert_eq!(
        planned(
            ACCOUNT_SWITCHED,
            json!({ "accountId": "acc_9", "sessionId": "ignored" })
        ),
        vec![
            Statement {
                sql: SESSION_ACCOUNT_SQL,
                values: values.clone(),
            },
            Statement {
                sql: LOOKUP_ACCOUNT_SQL,
                values,
            },
        ]
    );
}

#[test]
fn revocation_and_expiry_set_both_tables_status() {
    for (kind, status) in [(REVOKED, "revoked"), (EXPIRED, "expired")] {
        let values = vec![s(status), s(AT), s("ses_1")];
        assert_eq!(
            planned(kind, json!({ "accountId": ["ignored"] })),
            vec![
                Statement {
                    sql: SESSION_STATUS_SQL,
                    values: values.clone(),
                },
                Statement {
                    sql: LOOKUP_STATUS_SQL,
                    values,
                },
            ]
        );
    }
}

/// extractIdFromStreamId throws before any bind on a stream outside the
/// session prefix; a start reads no stream id.
#[test]
fn another_stream_poisons_every_handler_but_started() {
    for kind in [ACCOUNT_SWITCHED, REVOKED, EXPIRED] {
        let mut row = fact(kind, json!({ "accountId": ["x"] }));
        row.stream = "auth.sessions-ses_1".into();
        assert_eq!(plan(&row), Err(Stop::Poison("streamId")), "{kind}");
    }
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(STARTED, json!({ "userId": ["a"] }))),
        Err(Stop::ArrayBind("userId"))
    );
    assert_eq!(
        plan(&fact(STARTED, json!({ "expiresAt": {"at": 1} }))),
        Err(Stop::ObjectBind("expiresAt"))
    );
    assert_eq!(
        plan(&fact(ACCOUNT_SWITCHED, json!({ "accountId": [] }))),
        Err(Stop::ArrayBind("accountId"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("auth.session.refreshed", json!("text"))),
        Ok(None)
    );
}
