use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.api-key-key_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Plan {
    match plan(&fact(kind, payload)) {
        Ok(Some(plan)) => plan,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:identity.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Identity's worker graph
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

/// Identity declares a truncating group over both tables, with no
/// revision of its own; its handler set is the API key module's own.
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
        r#"      createProjectionHandlerSet({
        projectionName: "identity-api-key-projection",
        handlers: buildApiKeyProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement is the incumbent's text, once each except the lookup.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        CREATED_SQL,
        ROTATED_READ_SQL,
        ROTATED_SQL,
        REVOKED_READ_SQL,
        REVOKED_SQL,
        USED_SQL,
        LOOKUP_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query").count(), 7);
    assert_eq!(incumbent.matches("upsertApiKeyLookup(db,").count(), 3);
    assert_eq!(
        incumbent
            .matches(r#"const STREAM_PREFIX = "identity.api-key-";"#)
            .count(),
        1
    );
    // Created and rotated make the same active lookup call.
    assert_eq!(
        incumbent
            .matches(r#"await upsertApiKeyLookup(db, keyPrefix, apiKeyId, userId, "active", event.timing.recordedAt);"#)
            .count(),
        2
    );
    for binds in [
        "[keyPrefix, apiKeyId, userId, status, updatedAt],",
        "[apiKeyId, userId, name, keyPrefix, event.timing.recordedAt],",
        "[apiKeyId, keyPrefix, event.timing.recordedAt],",
        "[apiKeyId, event.timing.recordedAt],",
        r#"await upsertApiKeyLookup(db, row.key_prefix, apiKeyId, row.user_id, "revoked", event.timing.recordedAt);"#,
        "[apiKeyId, (event.data as { usedAt: string }).usedAt, event.timing.recordedAt],",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(incumbent.matches("if (userId) {").count(), 1);
    assert_eq!(incumbent.matches("if (row) {").count(), 1);
}

#[test]
fn a_created_key_upserts_the_key_and_an_active_lookup() {
    assert_eq!(
        planned(
            CREATED,
            json!({"apiKeyId": "key_1", "userId": "usr_1", "name": "CI", "keyPrefix": "ck_1"})
        ),
        Plan {
            read: None,
            writes: vec![
                Statement {
                    sql: CREATED_SQL,
                    values: vec![s("key_1"), s("usr_1"), s("CI"), s("ck_1"), s(AT)],
                },
                Statement {
                    sql: LOOKUP_SQL,
                    values: vec![s("ck_1"), s("key_1"), s("usr_1"), s("active"), s(AT)],
                },
            ],
            then: Then::Nothing,
        }
    );
    // Absent and null members bind NULL; numbers and booleans bind as String.
    assert_eq!(
        planned(
            CREATED,
            json!({"apiKeyId": 1e21, "name": false, "keyPrefix": null})
        )
        .writes[0]
            .values,
        vec![s("1e+21"), None, s("false"), None, s(AT)]
    );
}

#[test]
fn rotation_reads_the_user_then_updates_the_prefix() {
    assert_eq!(
        planned(ROTATED, json!({"keyPrefix": "ck_2"})),
        Plan {
            read: Some(Statement {
                sql: ROTATED_READ_SQL,
                values: vec![s("key_1")],
            }),
            writes: vec![Statement {
                sql: ROTATED_SQL,
                values: vec![s("key_1"), s("ck_2"), s(AT)],
            }],
            then: Then::LookupForUser {
                key_prefix: s("ck_2"),
                api_key_id: "key_1".into(),
                recorded_at: AT.into(),
            },
        }
    );
}

#[test]
fn revocation_reads_the_row_then_marks_it_revoked() {
    assert_eq!(
        planned(REVOKED, json!({})),
        Plan {
            read: Some(Statement {
                sql: REVOKED_READ_SQL,
                values: vec![s("key_1")],
            }),
            writes: vec![Statement {
                sql: REVOKED_SQL,
                values: vec![s("key_1"), s(AT)],
            }],
            then: Then::LookupForRow {
                api_key_id: "key_1".into(),
                recorded_at: AT.into(),
            },
        }
    );
    assert_eq!(
        lookup(s("ck_1"), "key_1", s("usr_1"), "revoked", AT),
        Statement {
            sql: LOOKUP_SQL,
            values: vec![s("ck_1"), s("key_1"), s("usr_1"), s("revoked"), s(AT)],
        }
    );
}

#[test]
fn use_sets_the_last_used_time() {
    assert_eq!(
        planned(USED, json!({"usedAt": "2026-12-02T00:00:00Z"})).writes,
        vec![Statement {
            sql: USED_SQL,
            values: vec![s("key_1"), s("2026-12-02T00:00:00Z"), s(AT)],
        }]
    );
}

/// extractIdFromStreamId throws before any bind on a stream outside the
/// handlers' prefix; created reads no stream id.
#[test]
fn another_stream_poisons_every_handler_but_created() {
    for kind in [ROTATED, REVOKED, USED] {
        let mut row = fact(kind, json!({"keyPrefix": ["x"], "usedAt": {"a": 1}}));
        row.stream = "identity.api-keys-key_1".into();
        assert_eq!(plan(&row), Err(Stop::Poison("streamId")), "{kind}");
    }
    let mut row = fact(CREATED, json!({"apiKeyId": "key_1"}));
    row.stream = "identity.other-1".into();
    assert!(matches!(plan(&row), Ok(Some(_))));
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(CREATED, json!({"name": ["a"]}))),
        Err(Stop::ArrayBind("name"))
    );
    assert_eq!(
        plan(&fact(ROTATED, json!({"keyPrefix": {"k": 1}}))),
        Err(Stop::ObjectBind("keyPrefix"))
    );
    assert_eq!(
        plan(&fact(USED, json!({"usedAt": [1]}))),
        Err(Stop::ArrayBind("usedAt"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("identity.api-key.viewed", json!("text"))),
        Ok(None)
    );
}
