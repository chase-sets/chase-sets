use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "collections.saved-list-list_1";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: STREAM.into(),
        version: 4,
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

fn steps(kind: &str, data: Value) -> Vec<Step> {
    match plan(&fact(kind, data)) {
        Ok(Some(Plan::Steps(steps))) => steps,
        other => panic!("{other:?}"),
    }
}

fn write(sql: &'static str, values: Vec<Option<String>>) -> Step {
    Step::Write(Statement { sql, values })
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:collections:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:collections.{PROJECTION}")
    );
    assert_eq!(REPLAY.subscription, format!("collections.{PROJECTION}"));
}

/// The replay is the incumbent subscription as Collections' worker graph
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

/// Collections declares a truncating group over the three tables, with no
/// revision of its own, and registers the handlers as a projection handler
/// set with the default types, prefixes and batch sizes. No manifest
/// subscription or other code writes the tables.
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
    let services = include_str!("../../../../../support/runtime-support/services.ts");
    assert_eq!(
        services
            .matches(
                r#"      createProjectionHandlerSet({
        projectionName: "collections.saved-list-shared-page-projection",
        handlers: buildSavedListSharedPageProjectionHandlers(db),
      }),
"#
            )
            .count(),
        1
    );
    assert_eq!(
        include_str!("../../../../../index.ts")
            .matches("  projectionHandlerSets: (services) => services.projectors,\n")
            .count(),
        1
    );
}

/// Each statement is the incumbent's template verbatim, bound from the values
/// array the incumbent builds, in its order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../shared-page-projection.ts");
    let templates = [
        CREATED_PAGE_SQL,
        CREATED_POLICY_SQL,
        DETAILS_SQL,
        ARCHIVED_SQL,
        VISIBILITY_SQL,
        COVER_SQL,
        LINE_ADDED_SQL,
        LINE_APPENDED_SQL,
        LINE_CHANGED_SQL,
        PAGE_TOUCH_SQL,
        LINE_DELETED_SQL,
        LINE_REMOVED_SQL,
        ORDER_READ_SQL,
        REORDERED_SQL,
        CONFIGURED_SQL,
        ROTATED_SQL,
        REVOKED_SQL,
        DISCLOSURE_SQL,
        POLICY_VERSION_SQL,
        PAGE_POLICY_VERSION_SQL,
    ];
    for sql in templates {
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    // Every template in the module is one of these, and each runs once per call.
    assert_eq!(source.matches('`').count(), 2 * templates.len());
    assert_eq!(source.matches(".query").count(), templates.len());
    for (pinned, count) in [
        (
            r#"        [event.data.listId, event.data.title, event.data.description, event.data.createdAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.ownerAccountId],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.title, event.data.description, event.data.changedAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.archivedAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.visibility, event.data.changedAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.lineId, event.data.changedAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.lineId, JSON.stringify(event.data.product), event.data.trackedQuantity],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.lineId, event.data.addedAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.lineId, event.data.trackedQuantity],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.changedAt, streamVersion(event)],"#,
            1,
        ),
        (r#"        [event.data.listId, event.data.lineId],"#, 1),
        (
            r#"        [event.data.listId, event.data.lineId, event.data.changedAt, streamVersion(event), removedLine],"#,
            1,
        ),
        (r#"        [event.data.listId],"#, 1),
        (
            r#"        [event.data.listId, JSON.stringify(reordered), event.data.changedAt, streamVersion(event)],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.ownerAccountId, streamVersion(event), event.data.configuredAt],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.verifier, event.data.generation, streamVersion(event), event.data.rotatedAt],"#,
            1,
        ),
        (
            r#"        [event.data.listId, event.data.generation, streamVersion(event), event.data.revokedAt],"#,
            1,
        ),
        (
            r#"    [listId, disclosure.showTrackedQuantities, disclosure.showCurrentEstimatedValue, policyVersion, changedAt],"#,
            1,
        ),
        (r#"    [listId, version, changedAt],"#, 2),
        (r#"      const removedLine = removed.rows.length > 0;"#, 1),
        (
            r#"      const current = stringArray(result.rows[0]?.ordered_line_ids);"#,
            1,
        ),
        (
            r#"      const reordered = reorderLine(current, event.data.lineId, event.data.afterLineId);"#,
            1,
        ),
        (
            r#"      await updatePolicyVersion(target, event.data.listId, streamVersion(event), event.data.changedAt);"#,
            1,
        ),
        (
            r#"      await updateSharedPagePolicyVersion(target, event.data.listId, streamVersion(event), event.data.rotatedAt);"#,
            1,
        ),
        (
            r#"      await updateSharedPagePolicyVersion(target, event.data.listId, streamVersion(event), event.data.revokedAt);"#,
            1,
        ),
        (
            r#"function reorderLine(current: readonly string[], lineId: string, afterLineId: string | null): string[] {"#,
            1,
        ),
        (r#"        event.data.disclosure,"#, 2),
    ] {
        assert_eq!(source.matches(pinned).count(), count, "{pinned}");
    }
    for body in [
        r#"function streamVersion(event: Readonly<{ streamVersion?: unknown }>) {
  const version = Number(event.streamVersion ?? 0);
  return Number.isSafeInteger(version) && version >= 0 ? version : 0;
}"#,
        r#"function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}"#,
        r#"function reorderLine(current: readonly string[], lineId: string, afterLineId: string | null): string[] {
  if (!current.includes(lineId)) return [...current];
  const without = current.filter((candidate) => candidate !== lineId);
  if (afterLineId === null) return [lineId, ...without];
  const index = without.indexOf(afterLineId);
  if (index < 0) return [...current];
  return [...without.slice(0, index + 1), lineId, ...without.slice(index + 1)];
}"#,
    ] {
        assert_eq!(source.matches(body).count(), 1, "{body}");
    }
    let mut keys: Vec<&str> = source
        .lines()
        .filter_map(|line| line.trim().strip_prefix('"')?.split_once("\":"))
        .map(|(key, _)| key)
        .collect();
    keys.sort_unstable();
    assert_eq!(keys, EVENT_TYPES);
}

#[test]
fn a_creation_writes_the_page_then_the_owner_policy() {
    assert_eq!(
        steps(
            CREATED,
            json!({ "listId": "list_1", "ownerAccountId": "acc_1", "title": "Binder", "createdAt": AT }),
        ),
        vec![
            write(
                CREATED_PAGE_SQL,
                vec![s("list_1"), s("Binder"), None, s(AT), s("4")]
            ),
            write(CREATED_POLICY_SQL, vec![s("list_1"), s("acc_1")]),
        ]
    );
}

#[test]
fn page_updates_bind_in_the_incumbent_order() {
    assert_eq!(
        steps(
            DETAILS_CHANGED,
            json!({ "listId": "list_1", "title": 7, "description": "d", "changedAt": AT })
        ),
        vec![write(
            DETAILS_SQL,
            vec![s("list_1"), s("7"), s("d"), s(AT), s("4")]
        )]
    );
    assert_eq!(
        steps(ARCHIVED, json!({ "listId": "list_1", "archivedAt": AT })),
        vec![write(ARCHIVED_SQL, vec![s("list_1"), s(AT), s("4")])]
    );
    assert_eq!(
        steps(
            VISIBILITY_CHANGED,
            json!({ "listId": "list_1", "visibility": "public" })
        ),
        vec![write(
            VISIBILITY_SQL,
            vec![s("list_1"), s("public"), None, s("4")]
        )]
    );
    assert_eq!(
        steps(
            COVER_CHANGED,
            json!({ "listId": "list_1", "lineId": null, "changedAt": AT })
        ),
        vec![write(COVER_SQL, vec![s("list_1"), None, s(AT), s("4")])]
    );
}

#[test]
fn lines_bind_the_product_as_json_text() {
    // The product's keys are in lexical order, so the text is the same whether
    // or not serde_json preserves member order; the jsonb cast orders them anyway.
    assert_eq!(
        steps(
            LINE_ADDED,
            json!({ "listId": "list_1", "lineId": "ln_1", "product": { "a": "x", "b": 1.50 }, "trackedQuantity": 3, "addedAt": AT })
        ),
        vec![
            write(
                LINE_ADDED_SQL,
                vec![s("list_1"), s("ln_1"), s(r#"{"a":"x","b":1.5}"#), s("3")]
            ),
            write(
                LINE_APPENDED_SQL,
                vec![s("list_1"), s("ln_1"), s(AT), s("4")]
            ),
        ]
    );
    // JSON.stringify(undefined) binds NULL; a string binds its JSON text.
    assert_eq!(
        steps(
            LINE_ADDED,
            json!({ "listId": "list_1", "trackedQuantity": 1 })
        )[0],
        write(LINE_ADDED_SQL, vec![s("list_1"), None, None, s("1")])
    );
    assert_eq!(
        steps(LINE_ADDED, json!({ "product": "x" }))[0],
        write(LINE_ADDED_SQL, vec![None, None, s("\"x\""), None])
    );
    assert_eq!(
        steps(
            LINE_CHANGED,
            json!({ "listId": "list_1", "lineId": "ln_1", "trackedQuantity": 2.5, "changedAt": AT })
        ),
        vec![
            write(LINE_CHANGED_SQL, vec![s("list_1"), s("ln_1"), s("2.5")]),
            write(PAGE_TOUCH_SQL, vec![s("list_1"), s(AT), s("4")]),
        ]
    );
}

#[test]
fn a_removal_binds_whether_the_delete_returned_a_row() {
    let Ok(Some(Plan::Removal { delete, update })) = plan(&fact(
        LINE_REMOVED,
        json!({ "listId": "list_1", "lineId": "ln_1", "changedAt": AT }),
    )) else {
        panic!("removal");
    };
    assert_eq!(
        delete,
        Statement {
            sql: LINE_DELETED_SQL,
            values: vec![s("list_1"), s("ln_1")]
        }
    );
    for (deleted, text) in [(true, "true"), (false, "false")] {
        assert_eq!(
            update.statement(deleted),
            Statement {
                sql: LINE_REMOVED_SQL,
                values: vec![s("list_1"), s("ln_1"), s(AT), s("4"), s(text)]
            }
        );
    }
}

#[test]
fn a_reorder_follows_reorder_line() {
    let ids = |items: &[&str]| items.iter().map(|i| (*i).to_owned()).collect::<Vec<_>>();
    let current = ids(&["a", "b", "c", "b"]);
    let order =
        |line: Value, after: Option<Value>| reorder_line(&current, Some(&line), after.as_ref());
    // Null moves the line, every copy of it, to the front.
    assert_eq!(
        order(json!("c"), Some(json!(null))),
        ids(&["c", "a", "b", "b"])
    );
    assert_eq!(order(json!("b"), Some(json!(null))), ids(&["b", "a", "c"]));
    // After another line: just behind its first copy.
    assert_eq!(
        order(json!("a"), Some(json!("c"))),
        ids(&["b", "c", "a", "b"])
    );
    assert_eq!(order(json!("b"), Some(json!("a"))), ids(&["a", "b", "c"]));
    // A missing or non-string after, the line itself, an unknown after, a
    // non-string or unknown line: the order is unchanged.
    for (line, after) in [
        (json!("a"), None),
        (json!("a"), Some(json!(1))),
        (json!("a"), Some(json!("a"))),
        (json!("a"), Some(json!("z"))),
        (json!(1), Some(json!(null))),
        (json!("z"), Some(json!(null))),
    ] {
        assert_eq!(order(line, after), current);
    }
    assert_eq!(reorder_line(&current, None, Some(&json!(null))), current);

    let Ok(Some(Plan::Reorder { read, update })) = plan(&fact(
        LINE_REORDERED,
        json!({ "listId": "list_1", "lineId": "b", "afterLineId": null, "changedAt": AT }),
    )) else {
        panic!("reorder");
    };
    assert_eq!(
        read,
        Statement {
            sql: ORDER_READ_SQL,
            values: vec![s("list_1")]
        }
    );
    // The stored order's strings only; a missing page or non-array is empty.
    assert_eq!(
        update
            .statement(Some(&json!(["a", 7, "b", null, "\u{e9}\""])))
            .values,
        vec![s("list_1"), s(r#"["b","a","é\""]"#), s(AT), s("4")]
    );
    for stored in [None, Some(json!({ "b": 1 }))] {
        let statement = update.statement(stored.as_ref());
        assert_eq!(statement.sql, REORDERED_SQL);
        assert_eq!(statement.values[1], s("[]"));
    }
}

#[test]
fn sharing_writes_the_policy_and_the_page_disclosure() {
    let disclosure = json!({ "showTrackedQuantities": true, "showCurrentEstimatedValue": "no" });
    assert_eq!(
        steps(
            CONFIGURED,
            json!({ "listId": "list_1", "ownerAccountId": "acc_1", "disclosure": disclosure, "configuredAt": AT })
        ),
        vec![
            write(CONFIGURED_SQL, vec![s("list_1"), s("acc_1"), s("4"), s(AT)]),
            write(
                DISCLOSURE_SQL,
                vec![s("list_1"), s("true"), s("no"), s("4"), s(AT)]
            ),
        ]
    );
    assert_eq!(
        steps(
            DISCLOSURE_CHANGED,
            json!({ "listId": "list_1", "disclosure": { "showTrackedQuantities": false }, "changedAt": AT })
        ),
        vec![
            write(
                DISCLOSURE_SQL,
                vec![s("list_1"), s("false"), None, s("4"), s(AT)]
            ),
            write(POLICY_VERSION_SQL, vec![s("list_1"), s("4"), s(AT)]),
        ]
    );
    // A non-object disclosure has neither member.
    assert_eq!(
        steps(DISCLOSURE_CHANGED, json!({ "disclosure": "x" }))[0],
        write(DISCLOSURE_SQL, vec![None, None, None, s("4"), None])
    );
    assert_eq!(
        steps(
            ACCESS_ROTATED,
            json!({ "listId": "list_1", "verifier": "v1", "generation": 2, "rotatedAt": AT })
        ),
        vec![
            write(
                ROTATED_SQL,
                vec![s("list_1"), s("v1"), s("2"), s("4"), s(AT)]
            ),
            write(PAGE_POLICY_VERSION_SQL, vec![s("list_1"), s("4"), s(AT)]),
        ]
    );
    assert_eq!(
        steps(
            ACCESS_REVOKED,
            json!({ "listId": "list_1", "generation": 3, "revokedAt": AT })
        ),
        vec![
            write(REVOKED_SQL, vec![s("list_1"), s("3"), s("4"), s(AT)]),
            write(PAGE_POLICY_VERSION_SQL, vec![s("list_1"), s("4"), s(AT)]),
        ]
    );
}

/// Reading a member of a null or missing disclosure throws: after the
/// configured policy write, and before any write on a disclosure change.
#[test]
fn a_null_or_missing_disclosure_throws_where_the_incumbent_does() {
    for disclosure in [None, Some(json!(null))] {
        let mut data = json!({ "listId": "list_1", "ownerAccountId": "acc_1", "configuredAt": AT });
        if let Some(value) = &disclosure {
            data["disclosure"] = value.clone();
        }
        let configured = steps(CONFIGURED, data.clone());
        assert_eq!(configured.len(), 2);
        assert!(matches!(configured[0], Step::Write(_)));
        assert_eq!(configured[1], Step::Throw);
        assert_eq!(steps(DISCLOSURE_CHANGED, data), vec![Step::Throw]);
    }
}

#[test]
fn the_version_is_a_safe_integer_or_zero() {
    let at = |version: i64| {
        let mut row = fact(ARCHIVED, json!({}));
        row.version = version;
        match plan(&row) {
            Ok(Some(Plan::Steps(steps))) => match &steps[0] {
                Step::Write(statement) => statement.values[2].clone(),
                Step::Throw => panic!("throw"),
            },
            other => panic!("{other:?}"),
        }
    };
    assert_eq!(at(0), s("0"));
    assert_eq!(at(9_007_199_254_740_991), s("9007199254740991"));
    assert_eq!(at(9_007_199_254_740_992), s("0"));
    assert_eq!(at(-1), s("0"));
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    assert_eq!(
        plan(&fact(CREATED, json!({ "title": ["a"] }))),
        Err(Stop::Bind("title"))
    );
    assert_eq!(
        plan(&fact(LINE_REMOVED, json!({ "lineId": { "a": 1 } }))),
        Err(Stop::Bind("lineId"))
    );
    assert_eq!(
        plan(&fact(LINE_REORDERED, json!({ "listId": [] }))),
        Err(Stop::Bind("listId"))
    );
    assert_eq!(
        plan(&fact(
            CONFIGURED,
            json!({ "disclosure": { "showTrackedQuantities": [true] } })
        )),
        Err(Stop::Bind("showTrackedQuantities"))
    );
    // The reorder's line ids are compared, not bound.
    assert!(matches!(
        plan(&fact(
            LINE_REORDERED,
            json!({ "lineId": ["a"], "afterLineId": {} })
        )),
        Ok(Some(Plan::Reorder { .. }))
    ));
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(plan(&fact(CREATED, payload)), Err(Stop::Data));
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "collections.saved-list.viewed",
        "collections.saved-list-sharing.viewed",
        "",
    ] {
        assert_eq!(plan(&fact(kind, json!(null))), Ok(None));
    }
}
