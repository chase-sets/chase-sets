use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.membership-mem_1".into(),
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

fn grants(role: &str) -> Option<String> {
    role_permissions(Some(role)).unwrap()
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

/// Auth declares a replay-only group over both tables, with no revision of
/// its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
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
            .matches("        \"identity.auth-identity-membership-projection\": () =>\n          buildAuthIdentityMembershipProjectionHandlers(services.db),")
            .count(),
        1
    );
}

/// The incumbent's handlers and helper calls, and the helpers' text that
/// renders them into the statements above.
#[test]
fn the_statements_are_the_incumbent_helpers_rendering() {
    let source = include_str!("../../identity-projection.ts");
    let start = source
        .find("export function buildAuthIdentityMembershipProjectionHandlers")
        .unwrap();
    let end = source
        .find("export function buildAuthIdentityInvitationProjectionHandlers")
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
    for pinned in [
        "      const { membershipId, userId, accountId, roleKey } = event.data as {\n        membershipId: string;\n        userId: string;\n        accountId: string;\n        roleKey: keyof typeof ROLE_PERMISSIONS;\n      };\n      await upsertRow(db, {\n        table: \"auth_identity_memberships\",\n        insertColumns: [\n          \"membership_id\",\n          \"user_id\",\n          \"account_id\",\n          \"role_key\",\n          \"role_permissions\",\n          \"status\",\n          \"updated_at\",\n        ],\n        conflictColumns: [\"membership_id\"],\n        values: {\n          membership_id: membershipId,\n          user_id: userId,\n          account_id: accountId,\n          role_key: roleKey,\n          role_permissions: ROLE_PERMISSIONS[roleKey],\n          status: \"active\",\n          updated_at: event.timing.recordedAt,\n        },\n        casts: { role_permissions: \"jsonb\" },\n      });\n      await upsertMembershipMirror(db, membershipId, userId, accountId, roleKey, \"active\", event.timing.recordedAt);",
        "      const membershipId = extractIdFromStreamId(event.streamId, \"identity.membership-\");\n      const roleKey = (event.data as { roleKey: keyof typeof ROLE_PERMISSIONS }).roleKey;\n      const existing = await db.query<{ user_id: string; account_id: string; status: string }>(\n        `SELECT user_id, account_id, status\n         FROM auth_identity_memberships\n         WHERE membership_id = $1`,\n        [membershipId],\n      );\n      const row = existing.rows[0];\n\n      await updateRow(db, {\n        table: \"auth_identity_memberships\",\n        setColumns: [\"role_key\", \"role_permissions\", \"updated_at\"],\n        values: {\n          role_key: roleKey,\n          role_permissions: ROLE_PERMISSIONS[roleKey],\n          updated_at: event.timing.recordedAt,\n        },\n        casts: { role_permissions: \"jsonb\" },\n        where: {\n          columns: [\"membership_id\"],\n          values: { membership_id: membershipId },\n        },\n      });\n\n      if (row) {\n        await upsertMembershipMirror(\n          db,\n          membershipId,\n          row.user_id,\n          row.account_id,\n          roleKey,\n          row.status,\n          event.timing.recordedAt,\n        );\n      }",
        "      const membershipId = extractIdFromStreamId(event.streamId, \"identity.membership-\");\n      const existing = await db.query<{\n        user_id: string;\n        account_id: string;\n        role_key: keyof typeof ROLE_PERMISSIONS;\n      }>(\n        `SELECT user_id, account_id, role_key\n         FROM auth_identity_memberships\n         WHERE membership_id = $1`,\n        [membershipId],\n      );\n\n      await transitionStatus(db, {\n        table: \"auth_identity_memberships\",\n        idColumn: \"membership_id\",\n        id: membershipId,\n        status: \"revoked\",\n        updatedAt: event.timing.recordedAt,\n      });\n\n      const row = existing.rows[0];\n      if (row) {\n        await upsertMembershipMirror(\n          db,\n          membershipId,\n          row.user_id,\n          row.account_id,\n          row.role_key,\n          \"revoked\",\n          event.timing.recordedAt,\n        );\n      }",
        "      const membershipId = extractIdFromStreamId(event.streamId, \"identity.membership-\");\n      const existing = await db.query<{\n        user_id: string;\n        account_id: string;\n        role_key: keyof typeof ROLE_PERMISSIONS;\n      }>(\n        `SELECT user_id, account_id, role_key\n         FROM auth_identity_memberships\n         WHERE membership_id = $1`,\n        [membershipId],\n      );\n\n      await transitionStatus(db, {\n        table: \"auth_identity_memberships\",\n        idColumn: \"membership_id\",\n        id: membershipId,\n        status: \"active\",\n        updatedAt: event.timing.recordedAt,\n      });\n\n      const row = existing.rows[0];\n      if (row) {\n        await upsertMembershipMirror(\n          db,\n          membershipId,\n          row.user_id,\n          row.account_id,\n          row.role_key,\n          \"active\",\n          event.timing.recordedAt,\n        );\n      }",
    ] {
        assert_eq!(handlers.matches(pinned).count(), 1, "{pinned}");
    }
    assert_eq!(handlers.matches("await ").count(), 11);
    assert_eq!(source.matches("async function upsertMembershipMirror(\n  db: PgQueryable,\n  membershipId: string,\n  userId: string,\n  accountId: string,\n  roleKey: keyof typeof ROLE_PERMISSIONS,\n  status: string,\n  updatedAt: string,\n) {\n  await upsertRow(db, {\n    table: \"auth_identity_user_memberships\",\n    insertColumns: [\"membership_id\", \"user_id\", \"account_id\", \"role_key\", \"role_permissions\", \"status\", \"updated_at\"],\n    conflictColumns: [\"membership_id\"],\n    values: {\n      membership_id: membershipId,\n      user_id: userId,\n      account_id: accountId,\n      role_key: roleKey,\n      role_permissions: ROLE_PERMISSIONS[roleKey],\n      status,\n      updated_at: updatedAt,\n    },\n    casts: { role_permissions: \"jsonb\" },\n  });\n}").count(), 1);
    // The reads, verbatim.
    assert_eq!(handlers.matches(&format!("`{ROLE_READ_SQL}`")).count(), 1);
    assert_eq!(handlers.matches(&format!("`{STATUS_READ_SQL}`")).count(), 2);
    assert_eq!(
        source
            .matches(r#"import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";"#)
            .count(),
        1
    );
    let helpers =
        include_str!("../../../../../../infrastructure/event-core-postgres/projection-helpers.ts");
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

/// `ROLE_PERMISSIONS` as Auth declares it, with each preset spread in place.
#[test]
fn the_role_grants_are_the_auth_declaration() {
    let source = include_str!("../../../../../../contracts/auth-context/index.ts");
    let body = |start: &str| {
        let from = source.find(start).expect(start) + start.len();
        let to = from + source[from..].find("\n} satisfies").unwrap();
        &source[from..to]
    };
    let mut presets: Vec<(&str, Vec<&str>)> = Vec::new();
    for line in body("export const PERMISSION_PRESETS = {\n").lines() {
        let (name, rest) = line.trim().split_once(": [").unwrap();
        let grants = rest
            .strip_suffix("],")
            .unwrap()
            .split(", ")
            .map(|g| g.trim_matches('"'))
            .collect();
        presets.push((name, grants));
    }
    let mut roles: Vec<(String, Vec<String>)> = Vec::new();
    for line in body("export const ROLE_PERMISSIONS = {\n").lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with("//") || line == "]," {
            continue;
        }
        if let Some(role) = line.strip_suffix(": [") {
            roles.push((role.trim_matches('"').to_owned(), Vec::new()));
        } else if let Some(preset) = line
            .strip_prefix("...PERMISSION_PRESETS.")
            .and_then(|p| p.strip_suffix(','))
        {
            let (_, grants) = presets.iter().find(|(name, _)| *name == preset).unwrap();
            let role = roles.last_mut().unwrap();
            role.1.extend(grants.iter().map(|g| (*g).to_owned()));
        } else {
            let grant = line.strip_prefix('"').and_then(|g| g.strip_suffix("\","));
            roles
                .last_mut()
                .unwrap()
                .1
                .push(grant.expect(line).to_owned());
        }
    }
    let ours: Vec<(String, Vec<String>)> = ROLE_PERMISSIONS
        .iter()
        .map(|(role, grants)| {
            (
                (*role).to_owned(),
                grants.iter().map(|g| (*g).to_owned()).collect(),
            )
        })
        .collect();
    assert_eq!(ours, roles);
    assert_eq!(roles.len(), 5);
}

#[test]
fn a_grant_upserts_the_membership_and_its_mirror() {
    let granted = planned(
        GRANTED,
        json!({"membershipId": "mem_2", "userId": "usr_1", "accountId": "acc_1", "roleKey": "viewer"}),
    );
    let values = vec![
        s("mem_2"),
        s("usr_1"),
        s("acc_1"),
        s("viewer"),
        grants("viewer"),
        s("active"),
        s(AT),
    ];
    assert_eq!(
        granted,
        Plan {
            read: None,
            writes: vec![
                Statement {
                    sql: GRANTED_SQL,
                    values: values.clone(),
                },
                Statement {
                    sql: MIRROR_SQL,
                    values,
                },
            ],
            then: Then::Nothing,
        }
    );
    let viewer = grants("viewer").unwrap();
    assert!(viewer.starts_with(r#"[""#) && viewer.contains(r#"",""#));
    // A grant reads no stream id; a scalar role key binds its text and finds
    // no role.
    let mut row = fact(GRANTED, json!({"membershipId": "mem_3", "roleKey": 7}));
    row.stream = "identity.other-1".into();
    assert_eq!(
        plan(&row).unwrap().unwrap().writes[1].values,
        vec![s("mem_3"), None, None, s("7"), None, s("active"), s(AT)]
    );
}

/// `ROLE_PERMISSIONS[roleKey]` finds only an own role; anything else,
/// including an inherited method, stringifies to undefined and binds NULL.
#[test]
fn an_unknown_role_binds_null_permissions() {
    for role in [
        None,
        s("owner2"),
        s("constructor"),
        s("toString"),
        s("true"),
    ] {
        assert_eq!(role_permissions(role.as_deref()), Ok(None), "{role:?}");
    }
    assert_eq!(
        role_permissions(Some("__proto__")),
        Err(Stop::PrototypeRole)
    );
    for (role, _) in ROLE_PERMISSIONS {
        assert!(grants(role).is_some());
    }
}

#[test]
fn a_role_change_reads_the_row_then_updates_and_mirrors() {
    assert_eq!(
        planned(
            ROLE_CHANGED,
            json!({"roleKey": "manager", "membershipId": "x"})
        ),
        Plan {
            read: Some(Statement {
                sql: ROLE_READ_SQL,
                values: vec![s("mem_1")],
            }),
            writes: vec![Statement {
                sql: ROLE_SQL,
                values: vec![s("manager"), grants("manager"), s(AT), s("mem_1")],
            }],
            then: Then::Mirror {
                membership_id: "mem_1".into(),
                role_key: Some(s("manager")),
                status: None,
                recorded_at: AT.into(),
            },
        }
    );
    assert_eq!(
        planned(ROLE_CHANGED, json!({})).writes[0].values,
        vec![None, None, s(AT), s("mem_1")]
    );
}

#[test]
fn revocation_and_reinstatement_mirror_the_stored_role() {
    for (kind, status) in [(REVOKED, "revoked"), (REINSTATED, "active")] {
        assert_eq!(
            planned(kind, json!({"roleKey": ["ignored"]})),
            Plan {
                read: Some(Statement {
                    sql: STATUS_READ_SQL,
                    values: vec![s("mem_1")],
                }),
                writes: vec![Statement {
                    sql: STATUS_SQL,
                    values: vec![s(status), s(AT), s("mem_1")],
                }],
                then: Then::Mirror {
                    membership_id: "mem_1".into(),
                    role_key: None,
                    status: Some(status),
                    recorded_at: AT.into(),
                },
            }
        );
    }
    assert_eq!(
        mirror("mem_1", s("usr_1"), None, s("owner"), s("revoked"), AT),
        Ok(Statement {
            sql: MIRROR_SQL,
            values: vec![
                s("mem_1"),
                s("usr_1"),
                None,
                s("owner"),
                grants("owner"),
                s("revoked"),
                s(AT)
            ],
        })
    );
    assert_eq!(
        mirror("mem_1", None, None, s("__proto__"), None, AT),
        Err(Stop::PrototypeRole)
    );
}

/// extractIdFromStreamId throws before any bind on a stream outside the
/// handlers' prefix; a grant reads no stream id.
#[test]
fn another_stream_poisons_every_handler_but_granted() {
    for kind in [ROLE_CHANGED, REVOKED, REINSTATED] {
        let mut row = fact(kind, json!({"roleKey": ["x"]}));
        row.stream = "identity.memberships-mem_1".into();
        assert_eq!(plan(&row), Err(Stop::Poison("streamId")), "{kind}");
    }
}

#[test]
fn arrays_objects_and_a_prototype_role_stall() {
    assert_eq!(
        plan(&fact(GRANTED, json!({"userId": ["a"]}))),
        Err(Stop::ArrayBind("userId"))
    );
    assert_eq!(
        plan(&fact(ROLE_CHANGED, json!({"roleKey": {"k": 1}}))),
        Err(Stop::ObjectBind("roleKey"))
    );
    for kind in [GRANTED, ROLE_CHANGED] {
        assert_eq!(
            plan(&fact(kind, json!({"roleKey": "__proto__"}))),
            Err(Stop::PrototypeRole),
            "{kind}"
        );
    }
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("identity.membership.viewed", json!("text"))),
        Ok(None)
    );
}
