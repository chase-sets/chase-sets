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
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:marketplace.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Marketplace's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../../tests/worker-graph.contract.json"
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

/// Marketplace declares a replay-only group over the one table, with no
/// revision of its own, and registers the projection's own handlers.
#[test]
fn the_context_declares_the_subscription_reset_and_table() {
    let context: Value =
        serde_json::from_str(include_str!("../../../../../../context.json")).unwrap();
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
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["subscriptionName"], json!(SUBSCRIPTION));
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../../../index.ts");
    assert!(index.contains(
        "\"identity.marketplace-review-account-source-projection\": () =>\n            buildReviewAccountProjectionHandlers(services.db),"
    ));
}

/// The statements, their binds and the slug are the incumbent's text.
#[test]
fn the_statements_and_binds_are_the_incumbent_text() {
    let source = include_str!("../../source-projection.ts");
    let start = source
        .find("export function buildReviewAccountProjectionHandlers")
        .unwrap();
    let end = source
        .find("export function buildReviewOrderSourceProjectionHandlers")
        .unwrap();
    let handlers = &source[start..end];
    for sql in [
        CREATED_SQL,
        PROFILE_SQL,
        SUSPENDED_SQL,
        REACTIVATED_SQL,
        CLOSED_SQL,
    ] {
        assert_eq!(handlers.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(handlers.matches(".query(").count(), 5);
    let mut keys: Vec<&str> = Vec::new();
    for line in handlers.lines() {
        if let Some(key) = line.trim().strip_prefix('"')
            && let Some((key, _)) = key.split_once("\": async (event) => {")
        {
            keys.push(key);
        }
    }
    assert_eq!(keys, EVENT_TYPES);
    for (pinned, count) in [
        (
            "      const slug = createReviewAccountSlug(displayName, accountId);",
            2,
        ),
        (
            "        [accountId, displayName, slug, event.timing.recordedAt],",
            2,
        ),
        (
            "        [extractIdFromStreamId(event.streamId, \"identity.account-\"), event.timing.recordedAt],",
            3,
        ),
        (
            "      const { accountId, displayName } = event.data as {",
            1,
        ),
        (
            "      const accountId = extractIdFromStreamId(event.streamId, \"identity.account-\");\n      const { displayName } = event.data as { displayName: string };",
            1,
        ),
    ] {
        assert_eq!(handlers.matches(pinned).count(), count, "{pinned}");
    }
    for pinned in [
        "const ID_SUFFIX_LABEL_LENGTH = 24;",
        "    .normalize(\"NFKD\")\n    .replace(/[\u{300}-\u{36f}]/g, \"\")\n    .replace(/&/g, \" and \")\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, \"-\")\n    .replace(/^-+|-+$/g, \"\")\n    .replace(/-{2,}/g, \"-\");",
        "  let hash = 0x811c9dc5;\n\n  for (const character of id) {\n    hash ^= character.charCodeAt(0);\n    hash = Math.imul(hash, 0x01000193) >>> 0;\n  }\n\n  return hash.toString(36);",
        "  const suffix = createSlugBase(id).slice(-ID_SUFFIX_LABEL_LENGTH).replace(/^-+/, \"\");\n\n  return `${suffix || \"item\"}-${hashId(id)}`;",
        "  const base = createSlugBase(displayName) || \"marketplace\";\n\n  return `${base}-${compactIdSuffix(accountId)}`;",
    ] {
        assert!(source.contains(pinned), "{pinned}");
    }
}

#[test]
fn a_created_account_binds_its_id_name_slug_and_time() {
    let statement = planned(
        CREATED,
        "identity.account-acc_1",
        json!({ "accountId": "acc_2", "displayName": "Caf\u{e9} & Foil", "email": "x" }),
    );
    assert_eq!(statement.sql, CREATED_SQL);
    assert_eq!(
        statement.values,
        vec![
            s("acc_2"),
            s("Caf\u{e9} & Foil"),
            Some(slug::account("Caf\u{e9} & Foil", "acc_2")),
            s(AT),
        ]
    );
    assert!(
        statement.values[2]
            .as_deref()
            .unwrap()
            .starts_with("cafe-and-foil-acc-2-")
    );
}

#[test]
fn a_profile_update_binds_the_stream_account() {
    let statement = planned(
        PROFILE_UPDATED,
        "identity.account-acc_1",
        json!({ "accountId": "acc_ignored", "displayName": "" }),
    );
    assert_eq!(statement.sql, PROFILE_SQL);
    assert_eq!(
        statement.values,
        vec![s("acc_1"), s(""), Some(slug::account("", "acc_1")), s(AT)]
    );
    assert!(
        statement.values[2]
            .as_deref()
            .unwrap()
            .starts_with("marketplace-acc-1-")
    );
}

#[test]
fn status_changes_bind_the_stream_account_and_time() {
    for (kind, sql) in [
        (SUSPENDED, SUSPENDED_SQL),
        (REACTIVATED, REACTIVATED_SQL),
        (CLOSED, CLOSED_SQL),
    ] {
        let statement = planned(kind, "identity.account-", json!({ "accountId": 7 }));
        assert_eq!(statement.sql, sql);
        assert_eq!(statement.values, vec![s(""), s(AT)]);
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "identity.account.email-verified",
        "identity.shipping-address.added",
        "marketplace.review.submitted",
    ] {
        assert_eq!(
            plan(&fact(kind, "identity.account-acc_1", json!(1))),
            Ok(None)
        );
    }
}

#[test]
fn a_non_object_payload_stalls() {
    for payload in [json!(null), json!("x"), json!([1]), json!(3)] {
        assert_eq!(
            plan(&fact(CLOSED, "identity.account-acc_1", payload)),
            Err(Stop::Data)
        );
    }
}

#[test]
fn the_handlers_throws_poison_the_stream() {
    let cases = [
        (
            CREATED,
            "identity.account-a",
            json!({ "accountId": "a" }),
            "displayName",
        ),
        (
            CREATED,
            "identity.account-a",
            json!({ "accountId": "a", "displayName": null }),
            "displayName",
        ),
        (
            CREATED,
            "identity.account-a",
            json!({ "accountId": 1, "displayName": "A" }),
            "accountId",
        ),
        // The name is slugged before the account id.
        (CREATED, "x", json!({ "displayName": ["A"] }), "displayName"),
        // The stream is read before the name.
        (
            PROFILE_UPDATED,
            "identity.accounts-a",
            json!({}),
            "streamId",
        ),
        (
            PROFILE_UPDATED,
            "identity.account-a",
            json!({ "displayName": { "a": 1 } }),
            "displayName",
        ),
        (SUSPENDED, "Identity.account-a", json!({}), "streamId"),
        (REACTIVATED, "identity.account", json!({}), "streamId"),
        (CLOSED, "marketplace.account-a", json!({}), "streamId"),
    ];
    for (kind, stream, data, member) in cases {
        assert_eq!(
            plan(&fact(kind, stream, data)),
            Err(Stop::Poison(member)),
            "{kind} {stream}"
        );
    }
}
