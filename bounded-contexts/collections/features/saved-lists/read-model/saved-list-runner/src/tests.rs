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

fn writes(kind: &str, data: Value) -> Vec<Statement> {
    match plan(&fact(kind, data)) {
        Ok(Some(Plan::Writes(statements))) => statements,
        other => panic!("{other:?}"),
    }
}

fn statement(sql: &'static str, values: Vec<Option<String>>) -> Statement {
    Statement { sql, values }
}

/// `refreshMembership` bound for list_1 at the fact's position and version.
fn refresh(removed: Option<String>, changed_at: Option<String>) -> Statement {
    statement(
        MEMBERSHIP_SQL,
        vec![s("list_1"), removed, changed_at, s("9"), s("4")],
    )
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(REPLAY.checkpoint, format!("{PROJECTION}:collections:v1"));
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:collections.{PROJECTION}")
    );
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

/// Collections declares a truncating group over the two tables, with no
/// revision of its own, and builds its manifest subscription from the
/// projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_tables() {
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
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    // No explicit name: the worker derives it from the target and projection.
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    assert_eq!(
        subscriptions[0]["projectionHandlerSetNames"],
        json!([PROJECTION])
    );
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"collections.collections-saved-list-projection\": () => buildSavedListProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// Each statement is the incumbent's template verbatim, bound from the values
/// array the incumbent builds, in its order.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../projection.ts");
    let templates = [
        MEMBERSHIP_SQL,
        CREATED_SQL,
        DETAILS_SQL,
        ARCHIVED_SQL,
        VISIBILITY_SQL,
        COVER_SQL,
        LINE_ADDED_SQL,
        LINE_CHANGED_SQL,
        LINE_REMOVED_SQL,
        LINE_REORDERED_SQL,
    ];
    for sql in templates {
        assert_eq!(source.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    // Every template in the module is one of these, and each runs once per call.
    assert_eq!(source.matches('`').count(), 2 * templates.len());
    assert_eq!(source.matches("db.query(").count(), templates.len());
    assert_eq!(source.matches("await refreshMembership(db, {").count(), 4);
    for (pinned, count) in [
        (
            "    [input.listId, input.removedLineId ?? null, input.changedAt, input.globalPosition, input.streamVersion],",
            1,
        ),
        (
            "          data.listId,\n          data.ownerAccountId,\n          data.title,\n          data.description,\n          data.visibility,\n          data.createdAt,\n          event.globalPosition,\n          event.streamVersion,\n",
            1,
        ),
        (
            "        [data.listId, data.title, data.description, data.changedAt, event.globalPosition, event.streamVersion],",
            1,
        ),
        (
            "        [data.listId, data.archivedAt, event.globalPosition, event.streamVersion],",
            1,
        ),
        (
            "        [data.listId, data.visibility, data.changedAt, event.globalPosition, event.streamVersion],",
            1,
        ),
        (
            "        [data.listId, data.lineId, data.changedAt, event.globalPosition, event.streamVersion],",
            1,
        ),
        (
            "          data.lineId,\n          data.listId,\n          data.product.catalogItemId,\n          data.product.productId,\n          JSON.stringify(data.product.selectedOptions),\n          data.trackedQuantity,\n          data.privateNotes,\n          JSON.stringify(data.privateTags),\n          data.addedAt,\n          event.streamVersion,\n",
            1,
        ),
        (
            "          data.listId,\n          data.lineId,\n          data.trackedQuantity,\n          data.privateNotes,\n          JSON.stringify(data.privateTags),\n          data.changedAt,\n          event.streamVersion,\n",
            1,
        ),
        (
            "        [data.listId, data.lineId, event.streamVersion],",
            1,
        ),
        (
            "        [data.listId, data.lineId, data.afterLineId, event.streamVersion],",
            1,
        ),
        (
            "        listId: data.listId,\n        changedAt: data.addedAt,\n",
            1,
        ),
        (
            "        listId: data.listId,\n        changedAt: data.changedAt,\n",
            3,
        ),
        ("        removedLineId: data.lineId,\n", 1),
        (
            "        streamVersion: event.streamVersion,\n        globalPosition: event.globalPosition,\n",
            4,
        ),
    ] {
        assert_eq!(source.matches(pinned).count(), count, "{pinned}");
    }
    let mut keys: Vec<&str> = source
        .lines()
        .filter_map(|line| line.trim().strip_prefix('"')?.split_once("\":"))
        .map(|(key, _)| key)
        .collect();
    keys.sort_unstable();
    let mut types = EVENT_TYPES;
    types.sort_unstable();
    assert_eq!(keys, types);
}

#[test]
fn list_facts_bind_their_members_position_and_version() {
    assert_eq!(
        writes(
            CREATED,
            json!({ "listId": "list_1", "ownerAccountId": "acc_1", "title": 7, "description": null, "visibility": "private", "createdAt": AT }),
        ),
        vec![statement(
            CREATED_SQL,
            vec![
                s("list_1"),
                s("acc_1"),
                s("7"),
                None,
                s("private"),
                s(AT),
                s("9"),
                s("4")
            ],
        )]
    );
    assert_eq!(
        writes(
            DETAILS_CHANGED,
            json!({ "listId": "list_1", "title": "T", "changedAt": AT })
        ),
        vec![statement(
            DETAILS_SQL,
            vec![s("list_1"), s("T"), None, s(AT), s("9"), s("4")],
        )]
    );
    assert_eq!(
        writes(ARCHIVED, json!({ "listId": "list_1", "archivedAt": AT })),
        vec![statement(
            ARCHIVED_SQL,
            vec![s("list_1"), s(AT), s("9"), s("4")]
        )]
    );
    assert_eq!(
        writes(
            VISIBILITY_CHANGED,
            json!({ "listId": "list_1", "visibility": "unlisted", "changedAt": AT })
        ),
        vec![statement(
            VISIBILITY_SQL,
            vec![s("list_1"), s("unlisted"), s(AT), s("9"), s("4")],
        )]
    );
    assert_eq!(
        writes(
            COVER_CHANGED,
            json!({ "listId": "list_1", "lineId": null, "changedAt": AT })
        ),
        vec![statement(
            COVER_SQL,
            vec![s("list_1"), None, s(AT), s("9"), s("4")]
        )]
    );
}

#[test]
fn line_facts_write_then_refresh_the_membership() {
    // Keys in lexical order: the text is the same with or without serde_json's
    // preserve_order, and selected_options is jsonb.
    let product = json!({ "catalogItemId": "cat_1", "productId": "prd_1", "selectedOptions": [{ "a": "\u{e9}", "b": 1.50 }] });
    assert_eq!(
        writes(
            LINE_ADDED,
            json!({ "listId": "list_1", "lineId": "ln_1", "product": product, "trackedQuantity": 3, "privateNotes": null, "privateTags": ["x"], "addedAt": AT }),
        ),
        vec![
            statement(
                LINE_ADDED_SQL,
                vec![
                    s("ln_1"),
                    s("list_1"),
                    s("cat_1"),
                    s("prd_1"),
                    s("[{\"a\":\"\u{e9}\",\"b\":1.5}]"),
                    s("3"),
                    None,
                    s(r#"["x"]"#),
                    s(AT),
                    s("4"),
                ],
            ),
            refresh(None, s(AT)),
        ]
    );
    assert_eq!(
        writes(
            LINE_CHANGED,
            json!({ "listId": "list_1", "lineId": "ln_1", "trackedQuantity": 2.5, "privateNotes": "n", "changedAt": AT }),
        ),
        vec![
            statement(
                LINE_CHANGED_SQL,
                vec![
                    s("list_1"),
                    s("ln_1"),
                    s("2.5"),
                    s("n"),
                    None,
                    s(AT),
                    s("4")
                ],
            ),
            refresh(None, s(AT)),
        ]
    );
    assert_eq!(
        writes(
            LINE_REMOVED,
            json!({ "listId": "list_1", "lineId": "ln_1", "changedAt": AT })
        ),
        vec![
            statement(LINE_REMOVED_SQL, vec![s("list_1"), s("ln_1"), s("4")]),
            refresh(s("ln_1"), s(AT)),
        ]
    );
    assert_eq!(
        writes(
            LINE_REORDERED,
            json!({ "listId": "list_1", "lineId": "ln_2", "afterLineId": null, "changedAt": AT }),
        ),
        vec![
            statement(
                LINE_REORDERED_SQL,
                vec![s("list_1"), s("ln_2"), None, s("4")]
            ),
            refresh(None, s(AT)),
        ]
    );
}

/// The list id comes from the payload, not the stream, as the incumbent reads it.
#[test]
fn the_payload_names_the_list() {
    assert_eq!(
        writes(ARCHIVED, json!({ "listId": "other", "archivedAt": AT }))[0].values[0],
        s("other")
    );
    assert_eq!(writes(ARCHIVED, json!({}))[0].values[0], None);
}

/// `data.product.catalogItemId` throws on a null or missing product before
/// any write, even when another member would stall; any other non-object
/// product binds its members as NULL.
#[test]
fn a_line_without_a_product_throws() {
    for data in [
        json!({ "listId": "list_1", "lineId": ["x"] }),
        json!({ "listId": "list_1", "product": null }),
    ] {
        assert_eq!(plan(&fact(LINE_ADDED, data)), Ok(Some(Plan::Throw)));
    }
    for product in [json!("card"), json!(1), json!([1])] {
        let insert = &writes(
            LINE_ADDED,
            json!({ "listId": "list_1", "lineId": "ln_1", "product": product, "trackedQuantity": 1, "addedAt": AT }),
        )[0];
        assert_eq!(insert.values[2..5], [None, None, None]);
        assert_eq!(insert.values[7], None);
    }
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    assert_eq!(
        plan(&fact(CREATED, json!({ "title": ["a"] }))),
        Err(Stop::Bind("title"))
    );
    assert_eq!(
        plan(&fact(
            LINE_ADDED,
            json!({ "product": { "catalogItemId": { "a": 1 } } })
        )),
        Err(Stop::Bind("catalogItemId"))
    );
    assert_eq!(
        plan(&fact(LINE_REORDERED, json!({ "afterLineId": [] }))),
        Err(Stop::Bind("afterLineId"))
    );
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(plan(&fact(CREATED, payload)), Err(Stop::Data));
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "collections.saved-list.viewed",
        "collections.saved-list-sharing.configured",
        "",
    ] {
        assert_eq!(plan(&fact(kind, json!(null))), Ok(None));
    }
}
