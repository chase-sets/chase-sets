use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "pricing.repricing-policy-pol_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn write(kind: &str, payload: Value) -> Statement {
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
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:pricing:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:pricing.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Pricing's worker graph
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

/// Pricing declares a replay-only group over the one table, with no
/// revision of its own; its handler set is the repricing policies module's own.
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
    assert_eq!(groups[0]["resetStrategy"], json!("replay-only"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    let runtime = include_str!("../../../api/runtime.ts");
    assert!(runtime.contains(
        r#"      createProjectionHandlerSet({
        projectionName: "pricing-repricing-policy-projection",
        handlers: buildRepricingPolicyProjectionHandlers(deps.db),
      }),"#
    ));
}

/// Each statement is the incumbent's text, with its binds in order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let incumbent = include_str!("../../projection.ts");
    for sql in [
        CREATED_SQL,
        REVISED_SQL,
        PAUSED_SQL,
        RESUMED_SQL,
        DELETED_SQL,
    ] {
        assert_eq!(incumbent.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(incumbent.matches(".query(").count(), 5);
    for pinned in [
        r#"const repricingPolicyStreamIdPrefix = "pricing.repricing-policy-";"#,
        "          data.policyId,\n          data.accountId,\n          data.name,\n          scopeKind,\n          scopeCategoryIds,\n          scopeListingIds,\n          data.excludedListingIds,\n          JSON.stringify(data.rules),\n          data.maxChangesPerDay,\n          data.createdAt,\n          data.authoringIntent ? JSON.stringify(data.authoringIntent) : null,\n        ],",
        "          policyIdFromStreamId(event.streamId),\n          data.name,\n          scopeKind,\n          scopeCategoryIds,\n          scopeListingIds,\n          data.excludedListingIds,\n          JSON.stringify(data.rules),\n          data.maxChangesPerDay,\n          data.revisedAt,\n          data.authoringIntent ? JSON.stringify(data.authoringIntent) : null,\n        ],",
        "[policyIdFromStreamId(event.streamId), data.pausedAt]",
        "[policyIdFromStreamId(event.streamId), data.resumedAt]",
        "[policyIdFromStreamId(event.streamId), data.deletedAt]",
        r#"      return { scopeKind: "all-listings", scopeCategoryIds: null, scopeListingIds: null };"#,
        r#"      return { scopeKind: "catalog-filter", scopeCategoryIds: scope.categoryIds, scopeListingIds: null };"#,
        r#"      return { scopeKind: "listing-set", scopeCategoryIds: null, scopeListingIds: scope.listingIds };"#,
        "      const { scopeKind, scopeCategoryIds, scopeListingIds } = scopeColumns(data.scope);",
    ] {
        assert!(incumbent.contains(pinned), "{pinned}");
    }
    assert_eq!(
        incumbent
            .matches(
                "const { scopeKind, scopeCategoryIds, scopeListingIds } = scopeColumns(data.scope);"
            )
            .count(),
        2
    );
}

#[test]
fn a_creation_binds_scope_arrays_rules_and_intent() {
    let statement = write(
        CREATED,
        json!({
            "policyId": "pol_1",
            "accountId": "acc_1",
            "name": "Floor",
            "scope": {"kind": "catalog-filter", "categoryIds": ["cat \"a\"", "b\\c", null, 7, true, ["n"]]},
            "excludedListingIds": [],
            "rules": [{"amount": 1.50, "kind": "floor"}],
            "maxChangesPerDay": 3,
            "createdAt": AT,
            "authoringIntent": {"goal": "x"},
        }),
    );
    assert_eq!(
        statement,
        Statement {
            sql: CREATED_SQL,
            values: vec![
                s("pol_1"),
                s("acc_1"),
                s("Floor"),
                s("catalog-filter"),
                s(r#"{"cat \"a\"","b\\c",NULL,"7","true",{"n"}}"#),
                None,
                s("{}"),
                // jsonb normalizes member order, so the text's order is immaterial;
                // the input's keys are in lexical order so either serde_json build agrees.
                s(r#"[{"amount":1.5,"kind":"floor"}]"#),
                s("3"),
                s(AT),
                s(r#"{"goal":"x"}"#),
            ],
        }
    );
}

#[test]
fn scopes_choose_their_columns() {
    let all = write(
        CREATED,
        json!({"scope": {"kind": "all-listings", "categoryIds": ["x"]}}),
    );
    assert_eq!(all.values[3..6], [s("all-listings"), None, None]);
    let set = write(
        CREATED,
        json!({"scope": {"kind": "listing-set", "listingIds": ["l1"]}}),
    );
    assert_eq!(set.values[3..6], [s("listing-set"), None, s(r#"{"l1"}"#)]);
    // An absent member binds NULL; JSON.stringify of undefined rules is
    // undefined, so NULL too.
    let bare = write(CREATED, json!({"scope": {"kind": "listing-set"}}));
    assert_eq!(bare.values[5], None);
    assert_eq!(bare.values[7], None);
    // JSON null rules are the text null.
    let null_rules = write(
        CREATED,
        json!({"scope": {"kind": "all-listings"}, "rules": null}),
    );
    assert_eq!(null_rules.values[7], s("null"));
}

#[test]
fn an_unrecognized_or_missing_scope_poisons() {
    for scope in [
        json!(null),
        json!("all-listings"),
        json!(["x"]),
        json!({}),
        json!({"kind": "ALL-LISTINGS"}),
    ] {
        assert_eq!(
            plan(&fact(CREATED, json!({"scope": scope}))),
            Err(Stop::Poison("scope")),
            "{scope}"
        );
    }
    assert_eq!(plan(&fact(REVISED, json!({}))), Err(Stop::Poison("scope")));
}

#[test]
fn only_a_truthy_intent_is_bound() {
    for intent in [json!(null), json!(false), json!(0), json!(""), json!(-0.0)] {
        let statement = write(
            CREATED,
            json!({"scope": {"kind": "all-listings"}, "authoringIntent": intent}),
        );
        assert_eq!(statement.values[10], None, "{intent}");
    }
    for (intent, text) in [
        (json!(true), "true"),
        (json!(2), "2"),
        (json!("x"), r#""x""#),
        (json!([]), "[]"),
    ] {
        let statement = write(
            CREATED,
            json!({"scope": {"kind": "all-listings"}, "authoringIntent": intent}),
        );
        assert_eq!(statement.values[10], s(text));
    }
}

#[test]
fn a_revision_and_the_status_changes_bind_the_stream_policy() {
    let revised = write(
        REVISED,
        json!({
            "name": "Ceiling",
            "scope": {"kind": "listing-set", "listingIds": ["l1", "l2"]},
            "excludedListingIds": ["l3"],
            "rules": [],
            "maxChangesPerDay": 1e21,
            "revisedAt": AT,
        }),
    );
    assert_eq!(
        revised,
        Statement {
            sql: REVISED_SQL,
            values: vec![
                s("pol_1"),
                s("Ceiling"),
                s("listing-set"),
                None,
                s(r#"{"l1","l2"}"#),
                s(r#"{"l3"}"#),
                s("[]"),
                s("1e+21"),
                s(AT),
                None,
            ],
        }
    );
    for (kind, sql, at) in [
        (PAUSED, PAUSED_SQL, "pausedAt"),
        (RESUMED, RESUMED_SQL, "resumedAt"),
        (DELETED, DELETED_SQL, "deletedAt"),
    ] {
        assert_eq!(
            write(kind, json!({ at: AT, "revisedAt": "other" })),
            Statement {
                sql,
                values: vec![s("pol_1"), s(AT)]
            }
        );
    }
}

/// The scope is read before the bind array, and the stream id is the bind
/// array's first member, so each throws before any member is sent.
#[test]
fn another_stream_poisons_after_the_scope_and_before_any_bind() {
    for kind in [REVISED, PAUSED, RESUMED, DELETED] {
        let mut row = fact(
            kind,
            json!({"scope": {"kind": "all-listings"}, "name": {"o": 1}}),
        );
        row.stream = "pricing.repricing-policies-pol_1".into();
        assert_eq!(plan(&row), Err(Stop::Poison("streamId")), "{kind}");
    }
    let mut row = fact(REVISED, json!({"scope": "x"}));
    row.stream = "pricing.repricing-policies-pol_1".into();
    assert_eq!(plan(&row), Err(Stop::Poison("scope")));
    // A creation reads no stream id.
    let mut row = fact(CREATED, json!({"scope": {"kind": "all-listings"}}));
    row.stream = "pricing.other-pol_1".into();
    assert!(plan(&row).is_ok());
}

#[test]
fn objects_bound_as_text_stall() {
    assert_eq!(
        plan(&fact(
            CREATED,
            json!({"scope": {"kind": "all-listings"}, "name": {"k": 1}})
        )),
        Err(Stop::ObjectBind("name"))
    );
    assert_eq!(
        plan(&fact(
            CREATED,
            json!({"scope": {"kind": "all-listings"}, "excludedListingIds": [{"k": 1}]})
        )),
        Err(Stop::ObjectBind("excludedListingIds"))
    );
    assert_eq!(
        plan(&fact(PAUSED, json!({"pausedAt": {"k": 1}}))),
        Err(Stop::ObjectBind("pausedAt"))
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    for kind in EVENT_TYPES {
        assert_eq!(plan(&fact(kind, json!("text"))), Err(Stop::Data), "{kind}");
    }
    assert_eq!(
        plan(&fact("pricing.repricing-policy.viewed", json!("text"))),
        Ok(None)
    );
}
