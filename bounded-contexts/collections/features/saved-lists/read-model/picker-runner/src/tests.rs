use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const STREAM: &str = "collections.saved-list-list_1";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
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

fn planned(kind: &str, data: Value) -> Statement {
    plan(&fact(kind, STREAM, data)).unwrap().unwrap()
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

/// Collections declares a replay-only group over the one table, with no
/// revision of its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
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
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"collections.collections-saved-list-picker-projection\": () =>\n          buildSavedListPickerProjectionHandlers(services.db),\n")
            .count(),
        1
    );
}

/// Each statement is the incumbent's template verbatim, bound from the values
/// array the incumbent builds, and the stream id is read as it reads it.
#[test]
fn the_statements_are_the_incumbent_text() {
    let source = include_str!("../../picker-projection.ts");
    for sql in [
        CREATED_SQL,
        DETAILS_SQL,
        ARCHIVED_SQL,
        LINE_ADDED_SQL,
        LINE_CHANGED_SQL,
        LINE_REMOVED_SQL,
        TOUCH_SQL,
    ] {
        assert_eq!(source.matches(&format!("`{sql}`,")).count(), 1, "{sql}");
    }
    for (pinned, count) in [
        (
            "const SAVED_LIST_STREAM_PREFIX = \"collections.saved-list-\";",
            1,
        ),
        (
            "  return extractIdFromStreamId(event.streamId, SAVED_LIST_STREAM_PREFIX);",
            1,
        ),
        (
            "        [listIdFrom(event), data.ownerAccountId, data.title, event.streamVersion, data.createdAt],",
            1,
        ),
        (
            "        [listIdFrom(event), data.title, event.streamVersion, data.changedAt],",
            1,
        ),
        (
            "        [listIdFrom(event), event.streamVersion, data.archivedAt],",
            1,
        ),
        (
            "        [listIdFrom(event), data.trackedQuantity, data.lineId, event.streamVersion, data.addedAt],",
            1,
        ),
        (
            "        [listIdFrom(event), data.lineId, data.trackedQuantity, event.streamVersion, data.changedAt],",
            1,
        ),
        (
            "        [listIdFrom(event), data.lineId, event.streamVersion, data.changedAt],",
            1,
        ),
        (
            "      [listIdFrom(event), event.streamVersion, data.changedAt ?? event.timing.recordedAt],",
            1,
        ),
        (
            "    \"collections.saved-list.visibility-changed\": updateVersionAndChangedAt(db),",
            1,
        ),
        (
            "    \"collections.saved-list.cover-changed\": updateVersionAndChangedAt(db),",
            1,
        ),
        (
            "    \"collections.saved-list.line-reordered\": updateVersionAndChangedAt(db),",
            1,
        ),
        ("db.query(", 7),
        ("await ", 7),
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
    let stream_id = include_str!("../../../../../../../contracts/event-core/stream-id.ts");
    assert_eq!(
        stream_id
            .matches("  if (!streamId.startsWith(prefix)) {\n    throw new Error(")
            .count(),
        1
    );
    assert_eq!(
        stream_id
            .matches("  return streamId.slice(prefix.length);")
            .count(),
        1
    );
}

#[test]
fn a_creation_binds_the_stream_list_its_members_and_version() {
    let statement = planned(
        CREATED,
        json!({ "listId": "other", "ownerAccountId": "acc_1", "title": "Binder", "createdAt": AT }),
    );
    assert_eq!(statement.sql, CREATED_SQL);
    assert_eq!(
        statement.values,
        vec![s("list_1"), s("acc_1"), s("Binder"), s("4"), s(AT)]
    );
}

#[test]
fn updates_bind_in_the_incumbent_order() {
    assert_eq!(
        planned(DETAILS_CHANGED, json!({ "title": 7, "changedAt": AT })).values,
        vec![s("list_1"), s("7"), s("4"), s(AT)]
    );
    assert_eq!(
        planned(ARCHIVED, json!({ "archivedAt": AT })).values,
        vec![s("list_1"), s("4"), s(AT)]
    );
    let added = planned(
        LINE_ADDED,
        json!({ "lineId": "ln_1", "trackedQuantity": 3, "addedAt": AT }),
    );
    assert_eq!(added.sql, LINE_ADDED_SQL);
    assert_eq!(
        added.values,
        vec![s("list_1"), s("3"), s("ln_1"), s("4"), s(AT)]
    );
    let changed = planned(
        LINE_CHANGED,
        json!({ "lineId": "ln_1", "trackedQuantity": 2.5, "changedAt": AT }),
    );
    assert_eq!(changed.sql, LINE_CHANGED_SQL);
    assert_eq!(
        changed.values,
        vec![s("list_1"), s("ln_1"), s("2.5"), s("4"), s(AT)]
    );
    let removed = planned(LINE_REMOVED, json!({ "lineId": true, "changedAt": null }));
    assert_eq!(removed.sql, LINE_REMOVED_SQL);
    assert_eq!(removed.values, vec![s("list_1"), s("true"), s("4"), None]);
}

#[test]
fn touches_fall_back_to_the_recorded_time_only_when_nullish() {
    for kind in [VISIBILITY_CHANGED, COVER_CHANGED, LINE_REORDERED] {
        for data in [json!({}), json!({ "changedAt": null })] {
            let statement = planned(kind, data);
            assert_eq!(statement.sql, TOUCH_SQL);
            assert_eq!(statement.values, vec![s("list_1"), s("4"), s(AT)]);
        }
        assert_eq!(
            planned(kind, json!({ "changedAt": "" })).values,
            vec![s("list_1"), s("4"), s("")]
        );
        assert_eq!(
            planned(kind, json!({ "changedAt": 0 })).values,
            vec![s("list_1"), s("4"), s("0")]
        );
    }
}

#[test]
fn a_foreign_stream_throws_before_any_member_is_read() {
    for kind in EVENT_TYPES {
        for stream in ["collections.saved-lists-x", "other.saved-list-x", ""] {
            assert_eq!(
                plan(&fact(kind, stream, json!({ "title": [1] }))),
                Err(Stop::Poison("streamId")),
                "{kind} {stream}"
            );
        }
    }
    // The prefix alone leaves an empty list id, as `slice` does.
    assert_eq!(
        planned_on("collections.saved-list-", ARCHIVED).values[0],
        s("")
    );
}

fn planned_on(stream: &str, kind: &str) -> Statement {
    plan(&fact(kind, stream, json!({}))).unwrap().unwrap()
}

#[test]
fn array_and_object_binds_and_non_object_payloads_stall() {
    assert_eq!(
        plan(&fact(CREATED, STREAM, json!({ "title": ["a"] }))),
        Err(Stop::Bind("title"))
    );
    assert_eq!(
        plan(&fact(LINE_ADDED, STREAM, json!({ "lineId": { "a": 1 } }))),
        Err(Stop::Bind("lineId"))
    );
    assert_eq!(
        plan(&fact(COVER_CHANGED, STREAM, json!({ "changedAt": [] }))),
        Err(Stop::Bind("changedAt"))
    );
    for payload in [json!(null), json!([]), json!("x"), json!(1)] {
        assert_eq!(plan(&fact(CREATED, STREAM, payload)), Err(Stop::Data));
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "collections.saved-list.viewed",
        "collections.saved-list.shared",
        "",
    ] {
        assert_eq!(plan(&fact(kind, "other", json!(null))), Ok(None));
    }
}
