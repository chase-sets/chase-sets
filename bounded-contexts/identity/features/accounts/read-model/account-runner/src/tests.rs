use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const ENF: &str = "enf_01J0000000000000000000000A";
const SUP: &str = "sup_7ZZZZZZZZZZZZZZZZZZZZZZZZZ";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.account-acc_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn planned(kind: &str, payload: Value) -> Vec<Step> {
    match plan(&fact(kind, payload)) {
        Ok(Some(steps)) => steps,
        other => panic!("{other:?}"),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
}

fn written(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Write(Statement { sql, values })
}

fn badges(change: Badge) -> Step {
    Step::Badges {
        account_id: "acc_1".into(),
        recorded_at: AT.into(),
        change,
    }
}

fn enforced(reason: &str, reference: Value) -> Value {
    json!({"enforcement": {
        "version": 1,
        "enforcementActionId": ENF,
        "reason": reason,
        "reference": reference,
    }})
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

/// Identity declares a truncating group over the accounts table alone, with no
/// revision of its own; its handler set is the account module's own.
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
        projectionName: "identity-account-projection",
        handlers: buildAccountProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Every statement is the incumbent's text, once each, with its binds.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        BADGES_READ_SQL,
        BADGES_SQL,
        CREATED_SQL,
        PROFILE_SQL,
        SUSPENDED_SQL,
        REACTIVATED_SQL,
        CLOSED_SQL,
        FOUNDERS_WINDOW_SQL,
        FOUNDER_NUMBER_SQL,
        FOUNDER_NUMBER_CLEAR_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches("db.query").count(), 10);
    assert_eq!(
        incumbent.matches("await updateAccountBadges(db, {").count(),
        2
    );
    assert_eq!(
        incumbent
            .matches(r#"const STREAM_PREFIX = "identity.account-";"#)
            .count(),
        1
    );
    for binds in [
        "[params.accountId, JSON.stringify(params.update(current)), params.recordedAt],",
        "[accountId, name, displayName, accountType, event.timing.recordedAt],",
        "[accountId, name, displayName, event.timing.recordedAt],",
        "[accountId, data.betaAccessStartedAt, data.foundersWindowEndsAt, event.timing.recordedAt],",
        "accountEnforcementProjectionValues(event, accountEnforcementReversalReasonCodes),",
        r#"if (badgeKey === "founding-account" && founderNumber !== undefined) {"#,
        r#"if (badgeKey === "founding-account") {"#,
        "update: (badges) => addAccountBadge(badges, badgeKey),",
        "update: (badges) => badges.filter((assignedBadgeKey) => assignedBadgeKey !== badgeKey),",
        "return [...new Set([...badges, badgeKey])].sort((left, right) => left.localeCompare(right));",
        "const current = readAccountBadgeKeys(result.rows[0]?.badges);",
    ] {
        assert_eq!(incumbent.matches(binds).count(), 1, "{binds}");
    }
    assert_eq!(
        incumbent
            .matches("accountEnforcementProjectionValues(event, accountEnforcementReasonCodes),")
            .count(),
        2
    );
    // The enforcement values: id, found, action, reason, reference, recorded time, position.
    assert_eq!(
        incumbent
            .matches(
                r#"    accountId,
    enforcement !== null,
    enforcement?.enforcementActionId ?? null,
    enforcement?.reason ?? null,
    enforcement?.reference === null || enforcement === null ? null : JSON.stringify(enforcement.reference),
    event.timing.recordedAt,
    event.globalPosition,"#
            )
            .count(),
        1
    );
}

/// The closed lists are Identity's own, in their declared order.
#[test]
fn the_badges_and_reasons_are_the_domain_lists() {
    let domain = include_str!("../../../domain/domain.ts");
    let badges = format!(
        "export const accountBadgeKeys = [{}] as const;",
        BADGE_KEYS.map(|k| format!("\"{k}\"")).join(", ")
    );
    assert_eq!(domain.matches(&badges).count(), 1);
    let mut sorted = BADGE_KEYS;
    sorted.sort_unstable();
    assert_eq!(sorted, BADGE_KEYS);
    let payloads =
        include_str!("../../../../../../../contracts/event-core/public-event-payloads/identity.ts");
    for (name, codes) in [
        ("accountEnforcementReasonCodes", &REASONS[..]),
        (
            "accountEnforcementReversalReasonCodes",
            &REVERSAL_REASONS[..],
        ),
    ] {
        let list = codes
            .iter()
            .map(|c| format!("  \"{c}\",\n"))
            .collect::<String>();
        let declared = format!("export const {name} = [\n{list}] as const;");
        assert_eq!(payloads.matches(&declared).count(), 1, "{name}");
    }
}

#[test]
fn a_created_account_upserts_from_the_payload() {
    assert_eq!(
        planned(
            CREATED,
            json!({"accountId": "acc_2", "name": "Shop", "displayName": "The Shop", "accountType": "business"})
        ),
        vec![written(
            CREATED_SQL,
            vec![s("acc_2"), s("Shop"), s("The Shop"), s("business"), s(AT)],
        )]
    );
    // Absent and null members bind NULL; numbers and booleans bind as String.
    let mut row = fact(
        CREATED,
        json!({"accountId": 1e21, "name": false, "displayName": null}),
    );
    row.stream = "identity.other-1".into();
    assert_eq!(
        plan(&row),
        Ok(Some(vec![written(
            CREATED_SQL,
            vec![s("1e+21"), s("false"), None, None, s(AT)],
        )]))
    );
}

#[test]
fn a_profile_and_founders_window_update_the_stream_account() {
    assert_eq!(
        planned(PROFILE_UPDATED, json!({"name": "N", "displayName": 2})),
        vec![written(
            PROFILE_SQL,
            vec![s("acc_1"), s("N"), s("2"), s(AT)]
        )]
    );
    assert_eq!(
        planned(
            FOUNDERS_WINDOW_OPENED,
            json!({"betaAccessStartedAt": "2026-12-01T00:00:00Z", "foundersWindowEndsAt": "2027-01-30T00:00:00Z"})
        ),
        vec![written(
            FOUNDERS_WINDOW_SQL,
            vec![
                s("acc_1"),
                s("2026-12-01T00:00:00Z"),
                s("2027-01-30T00:00:00Z"),
                s(AT)
            ]
        )]
    );
}

#[test]
fn enforcement_binds_the_parsed_action_and_the_position() {
    let reference = format!(r#"{{"kind":"support-request","supportRequestId":"{SUP}"}}"#);
    assert_eq!(
        planned(
            SUSPENDED,
            enforced(
                "payment-risk",
                json!({"supportRequestId": SUP, "kind": "support-request"})
            )
        ),
        vec![written(
            SUSPENDED_SQL,
            vec![
                s("acc_1"),
                s("true"),
                s(ENF),
                s("payment-risk"),
                Some(reference),
                s(AT),
                s("9")
            ]
        )]
    );
    assert_eq!(
        planned(CLOSED, enforced("seller-requested", Value::Null)),
        vec![written(
            CLOSED_SQL,
            vec![
                s("acc_1"),
                s("true"),
                s(ENF),
                s("seller-requested"),
                None,
                s(AT),
                s("9")
            ]
        )]
    );
    // A legacy fact without enforcement only moves the status.
    for (kind, sql) in [
        (SUSPENDED, SUSPENDED_SQL),
        (REACTIVATED, REACTIVATED_SQL),
        (CLOSED, CLOSED_SQL),
    ] {
        assert_eq!(
            planned(kind, json!({})),
            vec![written(
                sql,
                vec![s("acc_1"), s("false"), None, None, None, s(AT), s("9")]
            )]
        );
    }
    // A version written as 1.0 is the number 1.
    let mut data = enforced("appeal-upheld", Value::Null);
    data["enforcement"]["version"] = json!(1.0);
    assert!(matches!(plan(&fact(REACTIVATED, data)), Ok(Some(_))));
}

/// `parseAccountEnforcementEventData` throws, which quarantines the stream.
#[test]
fn an_enforcement_the_parser_refuses_poisons() {
    let refused = Err(Stop::Poison("enforcement"));
    let base = enforced("policy-violation", Value::Null);
    let mut cases = vec![
        json!({"other": 1}),
        json!({"enforcement": base["enforcement"].clone(), "extra": 1}),
        json!({"enforcement": null}),
        json!({"enforcement": [1]}),
        // A suspension reason on a reactivation.
        enforced("payment-risk", Value::Null),
    ];
    for (member, value) in [
        ("version", json!(2)),
        ("version", json!("1")),
        (
            "enforcementActionId",
            json!("enf_01j0000000000000000000000a"),
        ),
        (
            "enforcementActionId",
            json!("enf_8ZZZZZZZZZZZZZZZZZZZZZZZZZ"),
        ),
        (
            "enforcementActionId",
            json!("enf_01J000000000000000000000I"),
        ),
        (
            "enforcementActionId",
            json!("evt_01J0000000000000000000000A"),
        ),
        ("enforcementActionId", json!(7)),
        ("reason", json!("appeal-upheld")),
        ("reference", json!({"kind": "support-request"})),
        (
            "reference",
            json!({"kind": "ticket", "supportRequestId": SUP}),
        ),
        (
            "reference",
            json!({"kind": "support-request", "supportRequestId": "sup_1", "x": 1}),
        ),
        (
            "reference",
            json!({"kind": "support-request", "supportRequestId": "sup_1"}),
        ),
        ("reference", json!("support-request")),
    ] {
        let mut data = base.clone();
        data["enforcement"][member] = value;
        cases.push(data);
    }
    let mut missing = base.clone();
    missing["enforcement"]
        .as_object_mut()
        .unwrap()
        .remove("reference");
    cases.push(missing);
    let kinds = |i: usize| if i == 4 { REACTIVATED } else { SUSPENDED };
    for (i, data) in cases.into_iter().enumerate() {
        assert_eq!(plan(&fact(kinds(i), data.clone())), refused, "{data}");
    }
    assert!(strict_ulid(ENF, "enf"));
    for request in [
        SUP,
        "sup_0123456789abcdef0123456789",
        "sup_seed_case_1",
        &format!("sup_seed_{}", "z".repeat(128)),
    ] {
        assert!(support_request_id(request), "{request}");
    }
    for request in [
        ENF,
        "sup_",
        "sup_0123456789abcdef012345678",
        "sup_0123456789abcdef0123456789a",
        "sup_0123456789ABCDEFGHJKMNPQRf",
        "sup_seed_",
        "sup_seed_Case",
        "sup_seed_a-b",
        &format!("sup_seed_{}", "z".repeat(129)),
    ] {
        assert!(!support_request_id(request), "{request}");
    }
    let typed = include_str!("../../../../../../../contracts/primitives/typed-ids.ts");
    for rule in [
        r"return /^sup_(?:[0-9a-f]{26}|seed_[a-z0-9_]{1,128})$/.test(value)",
        r#": parseStrictTypedUlid(value, "sup");"#,
    ] {
        assert!(typed.contains(rule), "{rule}");
    }
    assert!(!strict_ulid("enf_", "enf"));
    assert!(!strict_ulid("enf01J0000000000000000000000A", "enf"));
}

#[test]
fn badges_are_read_then_written_with_the_founder_number() {
    assert_eq!(
        planned(
            BADGE_ASSIGNED,
            json!({"badgeKey": "founding-account", "founderNumber": 7})
        ),
        vec![
            badges(Badge::Assign("founding-account")),
            written(FOUNDER_NUMBER_SQL, vec![s("acc_1"), s("7")]),
        ]
    );
    // A null founder number is not undefined, so it binds NULL.
    assert_eq!(
        planned(
            BADGE_ASSIGNED,
            json!({"badgeKey": "founding-account", "founderNumber": null})
        )[1],
        written(FOUNDER_NUMBER_SQL, vec![s("acc_1"), None])
    );
    assert_eq!(
        planned(
            BADGE_ASSIGNED,
            json!({"badgeKey": "trusted-seller", "founderNumber": 7})
        ),
        vec![badges(Badge::Assign("trusted-seller"))]
    );
    assert_eq!(
        planned(BADGE_REMOVED, json!({"badgeKey": "founding-account"})),
        vec![
            badges(Badge::Remove(s("founding-account"))),
            written(FOUNDER_NUMBER_CLEAR_SQL, vec![s("acc_1")]),
        ]
    );
    // Removal binds nothing from the payload, so any key value is planned.
    assert_eq!(
        planned(BADGE_REMOVED, json!({"badgeKey": ["x"]})),
        vec![badges(Badge::Remove(None))]
    );
    assert_eq!(
        planned(BADGE_REMOVED, json!({"badgeKey": "gold"})),
        vec![badges(Badge::Remove(s("gold")))]
    );
    assert_eq!(
        badges_write("acc_1", "[]".into(), AT),
        Statement {
            sql: BADGES_SQL,
            values: vec![s("acc_1"), s("[]"), s(AT)]
        }
    );
}

/// `readAccountBadgeKeys`, then `addAccountBadge` or the removal filter.
#[test]
fn the_badge_set_follows_the_incumbent() {
    let stored = json!([
        "trusted-seller",
        3,
        "gold",
        "trusted-seller",
        null,
        "founding-account"
    ]);
    let after = |stored: Option<&Value>, change| badges_after(stored, &change);
    assert_eq!(
        after(Some(&stored), Badge::Assign("manual-payout-review")),
        r#"["founding-account","manual-payout-review","trusted-seller"]"#
    );
    // A removal keeps the stored order and duplicates of the known keys.
    assert_eq!(
        after(Some(&stored), Badge::Remove(s("founding-account"))),
        r#"["trusted-seller","trusted-seller"]"#
    );
    assert_eq!(
        after(Some(&stored), Badge::Remove(None)),
        r#"["trusted-seller","trusted-seller","founding-account"]"#
    );
    assert_eq!(
        after(Some(&stored), Badge::Remove(s("gold"))),
        r#"["trusted-seller","trusted-seller","founding-account"]"#
    );
    // No row, or a stored value that is not an array, reads as empty.
    assert_eq!(
        after(None, Badge::Assign("trusted-seller")),
        r#"["trusted-seller"]"#
    );
    assert_eq!(after(Some(&json!({"a": 1})), Badge::Remove(None)), "[]");
}

/// extractIdFromStreamId throws before any bind on a stream outside the
/// handlers' prefix; created reads no stream id.
#[test]
fn another_stream_poisons_every_handler_but_created() {
    for kind in EVENT_TYPES {
        let mut row = fact(
            kind,
            json!({"name": ["x"], "badgeKey": "gold", "enforcement": 1}),
        );
        row.stream = "identity.accounts-acc_1".into();
        let result = plan(&row);
        if kind == CREATED {
            assert_eq!(result, Err(Stop::ArrayBind("name")));
        } else {
            assert_eq!(result, Err(Stop::Poison("streamId")), "{kind}");
        }
    }
}

#[test]
fn arrays_objects_and_unknown_badges_stall() {
    assert_eq!(
        plan(&fact(CREATED, json!({"name": ["a"]}))),
        Err(Stop::ArrayBind("name"))
    );
    assert_eq!(
        plan(&fact(PROFILE_UPDATED, json!({"displayName": {"k": 1}}))),
        Err(Stop::ObjectBind("displayName"))
    );
    assert_eq!(
        plan(&fact(
            BADGE_ASSIGNED,
            json!({"badgeKey": "founding-account", "founderNumber": [1]})
        )),
        Err(Stop::ArrayBind("founderNumber"))
    );
    for key in [json!("gold"), json!(5), Value::Null] {
        assert_eq!(
            plan(&fact(BADGE_ASSIGNED, json!({"badgeKey": key}))),
            Err(Stop::BadgeKey)
        );
    }
    assert_eq!(plan(&fact(BADGE_ASSIGNED, json!({}))), Err(Stop::BadgeKey));
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("identity.account.viewed", json!("text"))),
        Ok(None)
    );
}
