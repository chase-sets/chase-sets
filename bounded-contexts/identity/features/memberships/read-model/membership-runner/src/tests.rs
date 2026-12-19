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

/// Identity declares a truncating group over both tables, with no revision
/// of its own; its handler set is the membership module's own.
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
    assert_eq!(
        runtime
            .matches(r#"projectionName: "identity-membership-projection","#)
            .count(),
        1
    );
    assert_eq!(
        runtime
            .matches("handlers: buildMembershipProjectionHandlers(deps.db),")
            .count(),
        1
    );
}

/// Every statement is the incumbent's text, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for (sql, count) in [
        (MIRROR_SQL, 1),
        (GRANTED_SQL, 1),
        (ROLE_READ_SQL, 1),
        (ROLE_SQL, 1),
        // Revoked and reinstated read the same columns.
        (STATUS_READ_SQL, 2),
        (REVOKED_SQL, 1),
        (REINSTATED_SQL, 1),
    ] {
        assert_eq!(
            incumbent.matches(&format!("`{sql}`")).count(),
            count,
            "{sql}"
        );
    }
    assert_eq!(incumbent.matches("db.query").count(), 8);
    assert_eq!(
        incumbent.matches("await upsertMembershipMirror(").count(),
        4
    );
    assert_eq!(incumbent.matches("if (row) {").count(), 3);
    assert_eq!(
        incumbent
            .matches(r#"const STREAM_PREFIX = "identity.membership-";"#)
            .count(),
        1
    );
    for binds in [
        "[membershipId, userId, accountId, roleKey, status, updatedAt],",
        "[membershipId, userId, accountId, roleKey, JSON.stringify(ROLE_PERMISSIONS[roleKey]), event.timing.recordedAt],",
        r#"await upsertMembershipMirror(db, membershipId, userId, accountId, roleKey, "active", event.timing.recordedAt);"#,
        "[membershipId, roleKey, JSON.stringify(ROLE_PERMISSIONS[roleKey]), event.timing.recordedAt],",
        "          row.user_id,\n          row.account_id,\n          roleKey,\n          row.status,\n",
        "          row.role_key,\n          \"revoked\",\n",
        "          row.role_key,\n          \"active\",\n",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(
        incumbent
            .matches("[membershipId, event.timing.recordedAt],")
            .count(),
        2
    );
    assert_eq!(
        incumbent
            .matches(r#"import { ROLE_PERMISSIONS } from "@chase-sets/auth-context";"#)
            .count(),
        1
    );
}

/// `ROLE_PERMISSIONS` as Auth declares it, with each preset spread in place.
#[test]
fn the_role_grants_are_the_auth_declaration() {
    let source = include_str!("../../../../../../../contracts/auth-context/index.ts");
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
    let plan = planned(
        GRANTED,
        json!({"membershipId": "mem_2", "userId": "usr_1", "accountId": "acc_1", "roleKey": "viewer"}),
    );
    assert_eq!(
        plan,
        Plan {
            read: None,
            writes: vec![
                Statement {
                    sql: GRANTED_SQL,
                    values: vec![
                        s("mem_2"),
                        s("usr_1"),
                        s("acc_1"),
                        s("viewer"),
                        grants("viewer"),
                        s(AT)
                    ],
                },
                Statement {
                    sql: MIRROR_SQL,
                    values: vec![
                        s("mem_2"),
                        s("usr_1"),
                        s("acc_1"),
                        s("viewer"),
                        s("active"),
                        s(AT)
                    ],
                },
            ],
            then: Then::Nothing,
        }
    );
    let viewer = grants("viewer").unwrap();
    assert!(viewer.starts_with(r#"[""#) && viewer.contains(r#"",""#));
    // A grant reads no stream id.
    let mut row = fact(GRANTED, json!({"membershipId": "mem_3", "roleKey": 7}));
    row.stream = "identity.other-1".into();
    assert_eq!(
        plan_of(&row).writes[0].values,
        vec![s("mem_3"), None, None, s("7"), None, s(AT)]
    );
}

fn plan_of(row: &Fact) -> Plan {
    plan(row).unwrap().unwrap()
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
        planned(ROLE_CHANGED, json!({"roleKey": "manager"})),
        Plan {
            read: Some(Statement {
                sql: ROLE_READ_SQL,
                values: vec![s("mem_1")],
            }),
            writes: vec![Statement {
                sql: ROLE_SQL,
                values: vec![s("mem_1"), s("manager"), grants("manager"), s(AT)],
            }],
            then: Then::Mirror {
                membership_id: "mem_1".into(),
                role_key: Some(s("manager")),
                status: None,
                recorded_at: AT.into(),
            },
        }
    );
}

#[test]
fn revocation_and_reinstatement_mirror_the_stored_role() {
    for (kind, sql, status) in [
        (REVOKED, REVOKED_SQL, "revoked"),
        (REINSTATED, REINSTATED_SQL, "active"),
    ] {
        assert_eq!(
            planned(kind, json!({})),
            Plan {
                read: Some(Statement {
                    sql: STATUS_READ_SQL,
                    values: vec![s("mem_1")],
                }),
                writes: vec![Statement {
                    sql,
                    values: vec![s("mem_1"), s(AT)],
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
        Statement {
            sql: MIRROR_SQL,
            values: vec![
                s("mem_1"),
                s("usr_1"),
                None,
                s("owner"),
                s("revoked"),
                s(AT)
            ],
        }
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
    assert_eq!(
        plan(&fact(ROLE_CHANGED, json!({"roleKey": "__proto__"}))),
        Err(Stop::PrototypeRole)
    );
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
