use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 2,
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

fn planned(kind: &str, stream: &str, data: Value) -> Statement {
    plan(&fact(kind, stream, data)).unwrap().unwrap()
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:identity:v1"));
    assert_eq!(REPLAY.lease, format!("projection-group:auth.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Auth's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value =
        serde_json::from_str(include_str!("../../../../tests/worker-graph.contract.json")).unwrap();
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

/// Auth declares a replay-only group over the one table, with no
/// revision of its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
    let context: Value = serde_json::from_str(include_str!("../../../../context.json")).unwrap();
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
    // No explicit name: the worker derives it from the target and projection.
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"identity.auth-identity-invitation-projection\": () =>\n          buildAuthIdentityInvitationProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// The incumbent's helper calls, and the helpers' text that renders them into
/// the statements above.
#[test]
fn the_statements_are_the_incumbent_helpers_rendering() {
    let source = include_str!("../../identity-projection.ts");
    let start = source
        .find("export function buildAuthIdentityInvitationProjectionHandlers")
        .unwrap();
    let end = source
        .find("export function buildAuthIdentityAccountCapabilityProjectionHandlers")
        .unwrap();
    let handlers = &source[start..end];
    let mut keys: Vec<&str> = Vec::new();
    for line in handlers.lines() {
        if let Some(key) = line.trim().strip_prefix('"')
            && let Some((key, _)) = key.split_once("\": async (event) => {")
        {
            keys.push(key);
        }
    }
    assert_eq!(keys, EVENT_TYPES);
    let stream = "      const invitationId = extractIdFromStreamId(event.streamId, \"identity.invitation-\");\n";
    let status = |s: &str| {
        format!(
            "{stream}      await transitionStatus(db, {{\n        table: \"auth_identity_invitations\",\n        idColumn: \"invitation_id\",\n        id: invitationId,\n        status: \"{s}\",\n        updatedAt: event.timing.recordedAt,\n      }});"
        )
    };
    for (pinned, count) in [
        (
            "      const { invitationId, accountId, email, roleKey, expiresAt } = event.data as {".to_owned(),
            1,
        ),
        (
            "      await upsertRow(db, {\n        table: \"auth_identity_invitations\",\n        insertColumns: [\n          \"invitation_id\",\n          \"account_id\",\n          \"email\",\n          \"role_key\",\n          \"status\",\n          \"expires_at\",\n          \"accepted_by_user_id\",\n          \"invited_by_user_id\",\n          \"updated_at\",\n        ],\n        conflictColumns: [\"invitation_id\"],\n        values: {\n          invitation_id: invitationId,\n          account_id: accountId,\n          email: normalizeAuthEmail(email),\n          role_key: roleKey,\n          status: \"pending\",\n          expires_at: expiresAt,\n          accepted_by_user_id: null,\n          invited_by_user_id: event.audit?.performedByUserId ?? null,\n          updated_at: event.timing.recordedAt,\n        },\n      });".to_owned(),
            1,
        ),
        (
            format!("{stream}      await updateRow(db, {{\n        table: \"auth_identity_invitations\",\n        setColumns: [\"expires_at\", \"updated_at\"],\n        values: {{\n          expires_at: (event.data as {{ expiresAt: string }}).expiresAt,\n          updated_at: event.timing.recordedAt,\n        }},\n        where: {{\n          columns: [\"invitation_id\"],\n          values: {{ invitation_id: invitationId }},\n        }},\n      }});"),
            1,
        ),
        (
            format!("{stream}      await updateRow(db, {{\n        table: \"auth_identity_invitations\",\n        setColumns: [\"status\", \"accepted_by_user_id\", \"updated_at\"],\n        values: {{\n          status: \"accepted\",\n          accepted_by_user_id: (event.data as {{ userId: string }}).userId,\n          updated_at: event.timing.recordedAt,\n        }},\n        where: {{\n          columns: [\"invitation_id\"],\n          values: {{ invitation_id: invitationId }},\n        }},\n      }});"),
            1,
        ),
        (status("cancelled"), 1),
        (status("declined"), 1),
        (status("expired"), 1),
        ("await ".to_owned(), 6),
        ("casts".to_owned(), 0),
        ("updateColumns".to_owned(), 0),
    ] {
        assert_eq!(handlers.matches(pinned.as_str()).count(), count, "{pinned}");
    }
    assert_eq!(
        source
            .matches("export function normalizeAuthEmail(value: string): string {\n  return value.trim().toLowerCase();\n}")
            .count(),
        1
    );
    let helpers =
        include_str!("../../../../../../infrastructure/event-core-postgres/projection-helpers.ts");
    for pinned in [
        "    (input.updateColumns ?? insertColumns.filter((column) => !conflictColumns.includes(column))) as readonly string[],",
        "    `INSERT INTO ${table} (${insertColumns.join(\", \")}) VALUES (${placeholders.join(\", \")}) ON CONFLICT (${conflict}) ${conflictAction}${returning}`,",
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
fn a_creation_binds_its_members_a_normalized_email_pending_and_time() {
    let statement = planned(
        CREATED,
        "identity.invitation-inv_1",
        json!({ "invitationId": "inv_2", "accountId": "acc_1", "email": " \u{feff}Ann.B@Example.TEST\n", "roleKey": "member", "expiresAt": "2026-12-08T00:00:00.000Z", "invitedBy": "x" }),
    );
    assert_eq!(statement.sql, CREATED_SQL);
    assert!(statement.audited);
    assert_eq!(
        statement.values,
        vec![
            s("inv_2"),
            s("acc_1"),
            s("ann.b@example.test"),
            s("member"),
            s("pending"),
            s("2026-12-08T00:00:00.000Z"),
            None,
            None,
            s(AT)
        ]
    );
    assert_eq!(statement.values[INVITED_BY], None);
}

#[test]
fn absent_members_bind_null_and_scalars_bind_their_text() {
    assert_eq!(
        planned(CREATED, "x", json!({ "email": "" })).values,
        vec![
            None,
            None,
            s(""),
            None,
            s("pending"),
            None,
            None,
            None,
            s(AT)
        ]
    );
    assert_eq!(
        planned(
            CREATED,
            "x",
            json!({ "invitationId": 7, "accountId": true, "email": "a@b", "roleKey": 1.5e300, "expiresAt": false })
        )
        .values,
        vec![
            s("7"),
            s("true"),
            s("a@b"),
            s("1.5e+300"),
            s("pending"),
            s("false"),
            None,
            None,
            s(AT)
        ]
    );
}

#[test]
fn a_non_string_email_throws_before_any_bind() {
    for data in [
        json!({ "invitationId": ["a"] }),
        json!({ "email": null, "roleKey": {} }),
        json!({ "email": 7 }),
        json!({ "email": ["a@b"] }),
        json!({ "email": { "a": 1 } }),
        json!({ "email": true }),
    ] {
        assert_eq!(
            plan(&fact(CREATED, "identity.invitation-a", data.clone())),
            Err(Stop::Poison("email")),
            "{data}"
        );
    }
}

#[test]
fn an_email_lowercases_ascii_and_keeps_characters_that_are_already_lowercase() {
    for (email, normalized) in [
        ("A@B.C", "a@b.c"),
        (
            "  caf\u{e9}@b\u{fc}cher.test ",
            "caf\u{e9}@b\u{fc}cher.test",
        ),
        ("\u{3000}\u{2028}x@Y\u{a0}", "x@y"),
        ("\u{3c3}\u{3c2}@\u{43f}.test", "\u{3c3}\u{3c2}@\u{43f}.test"),
        ("\u{1f600}@\u{2170}x", "\u{1f600}@\u{2170}x"),
        ("\u{85}a@b\u{85}", "\u{85}a@b\u{85}"),
    ] {
        assert_eq!(normalize_email(email), Ok(normalized.to_owned()), "{email}");
    }
}

/// Any character whose lowercase is not itself under Rust's tables (including
/// two-character and context-dependent mappings) is refused rather than
/// lowercased, so the port never depends on case tables matching V8's.
#[test]
fn an_email_with_a_non_ascii_uppercase_stalls() {
    for email in [
        "CAF\u{c9}@x",
        "\u{130}@x",
        "\u{3a3}@x",
        "x@\u{41f}",
        "\u{1e9e}@x",
        "\u{2c00}@x",
        "\u{2160}@x",
    ] {
        assert_eq!(normalize_email(email), Err(Stop::Case), "{email}");
        assert_eq!(
            plan(&fact(CREATED, "x", json!({ "email": email }))),
            Err(Stop::Case),
            "{email}"
        );
    }
}

/// The incumbent's Node (24.x, ICU 78) carries Unicode 17 case tables. A
/// character V8 lowercases is refused here only when Rust's tables are at
/// least as new, which the image toolchain must keep.
#[test]
fn rust_case_tables_are_at_least_the_incumbent_s_unicode_version() {
    assert!(
        char::UNICODE_VERSION >= (17, 0, 0),
        "{:?}",
        char::UNICODE_VERSION
    );
}

#[test]
fn a_resend_binds_its_expiry_time_and_the_stream_invitation() {
    let statement = planned(
        RESENT,
        "identity.invitation-inv_1",
        json!({ "invitationId": "ignored", "expiresAt": "2027-01-01T00:00:00Z" }),
    );
    assert_eq!(statement.sql, RESENT_SQL);
    assert!(!statement.audited);
    assert_eq!(
        statement.values,
        vec![s("2027-01-01T00:00:00Z"), s(AT), s("inv_1")]
    );
}

#[test]
fn an_acceptance_binds_accepted_the_user_time_and_stream_invitation() {
    let statement = planned(
        ACCEPTED,
        "identity.invitation-inv_1",
        json!({ "userId": "usr_9", "accountId": "acc_1" }),
    );
    assert_eq!(statement.sql, ACCEPTED_SQL);
    assert_eq!(
        statement.values,
        vec![s("accepted"), s("usr_9"), s(AT), s("inv_1")]
    );
    assert_eq!(
        planned(ACCEPTED, "identity.invitation-", json!({})).values,
        vec![s("accepted"), None, s(AT), s("")]
    );
}

#[test]
fn status_changes_bind_the_status_time_and_stream_invitation() {
    for (kind, status) in [
        (CANCELLED, "cancelled"),
        (DECLINED, "declined"),
        (EXPIRED, "expired"),
    ] {
        let statement = planned(kind, "identity.invitation-inv_1", json!({ "email": [7] }));
        assert_eq!(statement.sql, STATUS_SQL);
        assert!(!statement.audited);
        assert_eq!(statement.values, vec![s(status), s(AT), s("inv_1")]);
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "identity.invitation.viewed",
        "identity.membership.added",
        "identity.account.created",
    ] {
        assert_eq!(
            plan(&fact(kind, "identity.invitation-inv_1", json!(1))),
            Ok(None)
        );
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for kind in EVENT_TYPES {
        for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
            assert_eq!(
                plan(&fact(kind, "identity.invitation-inv_1", payload)),
                Err(Stop::Data)
            );
        }
    }
}

#[test]
fn an_array_or_object_bind_stalls() {
    let cases = [
        (
            CREATED,
            json!({ "email": "a@b", "invitationId": ["a"] }),
            "invitationId",
        ),
        (
            CREATED,
            json!({ "email": "a@b", "expiresAt": { "b": 1, "a": 2 } }),
            "expiresAt",
        ),
        (RESENT, json!({ "expiresAt": [] }), "expiresAt"),
        (ACCEPTED, json!({ "userId": {} }), "userId"),
    ];
    for (kind, data, member) in cases {
        assert_eq!(
            plan(&fact(kind, "identity.invitation-a", data)),
            Err(Stop::Bind(member)),
            "{kind}"
        );
    }
}

#[test]
fn a_stream_outside_the_invitation_prefix_poisons_it() {
    // The stream is read before any member is bound; a creation reads none.
    for (kind, stream, data) in [
        (
            RESENT,
            "identity.invitations-a",
            json!({ "expiresAt": ["A"] }),
        ),
        (ACCEPTED, "Identity.invitation-a", json!({ "userId": {} })),
        (CANCELLED, "identity.invitation", json!({})),
        (DECLINED, "other.identity.invitation-a", json!({})),
        (EXPIRED, "identity.account-a", json!({})),
    ] {
        assert_eq!(
            plan(&fact(kind, stream, data)),
            Err(Stop::Poison("streamId")),
            "{kind} {stream}"
        );
    }
    assert!(plan(&fact(CREATED, "other", json!({ "email": "a@b" }))).is_ok());
}
