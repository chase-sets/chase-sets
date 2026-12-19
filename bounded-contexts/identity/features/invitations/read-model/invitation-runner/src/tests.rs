use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.invitation-inv_1".into(),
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

/// Identity declares a truncating group over its one table, with no
/// revision of its own; its handler set is the invitation module's own.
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
        projectionName: "identity-invitation-projection",
        handlers: buildInvitationProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement is the incumbent's text, once each, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        CREATED_SQL,
        RESENT_SQL,
        CANCELLED_SQL,
        ACCEPTED_SQL,
        DECLINED_SQL,
        EXPIRED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query").count(), 6);
    assert_eq!(
        incumbent
            .matches(r#"const STREAM_PREFIX = "identity.invitation-";"#)
            .count(),
        1
    );
    assert_eq!(
        incumbent
            .matches("const invitationId = extractIdFromStreamId(event.streamId, STREAM_PREFIX);")
            .count(),
        5
    );
    for (binds, count) in [
        (
            "[invitationId, accountId, email, roleKey, expiresAt, event.timing.recordedAt],",
            1,
        ),
        (
            "[invitationId, (event.data as { expiresAt: string }).expiresAt, event.timing.recordedAt],",
            1,
        ),
        (
            "[invitationId, (event.data as { userId: string }).userId, event.timing.recordedAt],",
            1,
        ),
        ("[invitationId, event.timing.recordedAt],", 3),
    ] {
        assert_eq!(incumbent.matches(binds).count(), count, "{binds}");
    }
}

#[test]
fn a_created_invitation_upserts_it_as_pending() {
    assert_eq!(
        planned(
            CREATED,
            json!({
                "invitationId": "inv_1",
                "accountId": "acc_1",
                "email": "a@example.test",
                "roleKey": "staff",
                "expiresAt": "2026-12-08T00:00:00.000Z"
            })
        ),
        Statement {
            sql: CREATED_SQL,
            values: vec![
                s("inv_1"),
                s("acc_1"),
                s("a@example.test"),
                s("staff"),
                s("2026-12-08T00:00:00.000Z"),
                s(AT)
            ],
        }
    );
    // Absent and null members bind NULL; numbers and booleans bind as String.
    assert_eq!(
        planned(
            CREATED,
            json!({"invitationId": 1e21, "email": true, "roleKey": null})
        )
        .values,
        vec![s("1e+21"), None, s("true"), None, None, s(AT)]
    );
}

#[test]
fn a_resend_sets_the_new_expiry() {
    assert_eq!(
        planned(RESENT, json!({"expiresAt": "2026-12-09T00:00:00Z"})),
        Statement {
            sql: RESENT_SQL,
            values: vec![s("inv_1"), s("2026-12-09T00:00:00Z"), s(AT)],
        }
    );
}

#[test]
fn acceptance_records_the_accepting_user() {
    assert_eq!(
        planned(ACCEPTED, json!({"userId": "usr_1"})),
        Statement {
            sql: ACCEPTED_SQL,
            values: vec![s("inv_1"), s("usr_1"), s(AT)],
        }
    );
    assert_eq!(planned(ACCEPTED, json!({})).values[1], None);
}

#[test]
fn cancel_decline_and_expiry_set_the_status() {
    for (kind, sql) in [
        (CANCELLED, CANCELLED_SQL),
        (DECLINED, DECLINED_SQL),
        (EXPIRED, EXPIRED_SQL),
    ] {
        // These read nothing from the payload.
        assert_eq!(
            planned(kind, json!({"status": ["x"]})),
            Statement {
                sql,
                values: vec![s("inv_1"), s(AT)],
            },
            "{kind}"
        );
    }
}

/// extractIdFromStreamId throws before any bind on a stream outside the
/// handlers' prefix; created reads no stream id.
#[test]
fn another_stream_poisons_every_handler_but_created() {
    for kind in [RESENT, ACCEPTED, CANCELLED, DECLINED, EXPIRED] {
        let mut row = fact(kind, json!({"expiresAt": ["x"], "userId": {"a": 1}}));
        row.stream = "identity.invitations-inv_1".into();
        assert_eq!(plan(&row), Err(Stop::Poison("streamId")), "{kind}");
    }
    let mut row = fact(CREATED, json!({"invitationId": "inv_1"}));
    row.stream = "identity.other-1".into();
    assert!(matches!(plan(&row), Ok(Some(_))));
}

#[test]
fn arrays_and_objects_bound_directly_stall() {
    assert_eq!(
        plan(&fact(CREATED, json!({"email": ["a"], "roleKey": {"k": 1}}))),
        Err(Stop::ArrayBind("email"))
    );
    assert_eq!(
        plan(&fact(RESENT, json!({"expiresAt": {"k": 1}}))),
        Err(Stop::ObjectBind("expiresAt"))
    );
    assert_eq!(
        plan(&fact(ACCEPTED, json!({"userId": [1]}))),
        Err(Stop::ArrayBind("userId"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("identity.invitation.viewed", json!("text"))),
        Ok(None)
    );
}
