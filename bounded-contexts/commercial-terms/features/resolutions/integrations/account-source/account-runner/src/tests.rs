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
        format!("projection-group:commercial-terms.{PROJECTION}")
    );
}

/// The replay is the incumbent subscription as Commercial Terms' worker graph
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

/// Commercial Terms declares a replay-only group over the one table, with no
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
    let index = include_str!("../../../../../../index.ts");
    assert_eq!(
        index
            .matches("\"identity.commercial-terms-account-projection\": () =>\n          buildCommercialTermsAccountProjectionHandlers(services.db),")
            .count(),
        1
    );
}

/// The statements and their binds are the incumbent's text.
#[test]
fn the_statements_and_binds_are_the_incumbent_text() {
    let source = include_str!("../../account-projection.ts");
    let start = source
        .find("export function buildCommercialTermsAccountProjectionHandlers")
        .unwrap();
    let handlers = &source[start..];
    for sql in [
        CREATED_SQL,
        PROFILE_SQL,
        FOUNDERS_SQL,
        SUSPENDED_SQL,
        REACTIVATED_SQL,
        CLOSED_SQL,
    ] {
        assert_eq!(handlers.matches(&format!("`{sql}`")).count(), 1, "{sql}");
    }
    assert_eq!(handlers.matches(".query(").count(), 6);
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
            "      const accountId = event.streamId.replace(\"identity.account-\", \"\");",
            5,
        ),
        (
            "        [data.accountId, data.name, data.displayName, data.accountType, event.timing.recordedAt],",
            1,
        ),
        (
            "        [accountId, data.name, data.displayName, event.timing.recordedAt],",
            1,
        ),
        (
            "        [accountId, data.betaAccessStartedAt, data.foundersWindowEndsAt, event.timing.recordedAt],",
            1,
        ),
        ("        [accountId, event.timing.recordedAt],", 3),
    ] {
        assert_eq!(handlers.matches(pinned).count(), count, "{pinned}");
    }
}

#[test]
fn a_created_account_binds_its_members_and_time() {
    let statement = planned(
        CREATED,
        "identity.account-acc_1",
        json!({ "accountId": "acc_2", "name": "Ann", "displayName": "Caf\u{e9}", "accountType": "seller", "email": "x" }),
    );
    assert_eq!(statement.sql, CREATED_SQL);
    assert_eq!(
        statement.values,
        vec![s("acc_2"), s("Ann"), s("Caf\u{e9}"), s("seller"), s(AT)]
    );
}

#[test]
fn absent_members_bind_null_and_scalars_bind_their_text() {
    assert_eq!(
        planned(CREATED, "x", json!({ "name": null })).values,
        vec![None, None, None, None, s(AT)]
    );
    assert_eq!(
        planned(
            CREATED,
            "x",
            json!({ "accountId": 7, "name": true, "displayName": 1.5e300, "accountType": false })
        )
        .values,
        vec![s("7"), s("true"), s("1.5e+300"), s("false"), s(AT)]
    );
}

#[test]
fn updates_bind_the_stream_account() {
    let profile = planned(
        PROFILE_UPDATED,
        "identity.account-acc_1",
        json!({ "accountId": "ignored", "name": "N", "displayName": "D" }),
    );
    assert_eq!(profile.sql, PROFILE_SQL);
    assert_eq!(profile.values, vec![s("acc_1"), s("N"), s("D"), s(AT)]);
    let founders = planned(
        FOUNDERS_WINDOW_OPENED,
        "identity.account-acc_1",
        json!({ "betaAccessStartedAt": "2026-12-01T00:00:00Z", "foundersWindowEndsAt": 5 }),
    );
    assert_eq!(founders.sql, FOUNDERS_SQL);
    assert_eq!(
        founders.values,
        vec![s("acc_1"), s("2026-12-01T00:00:00Z"), s("5"), s(AT)]
    );
    for (kind, sql) in [
        (SUSPENDED, SUSPENDED_SQL),
        (REACTIVATED, REACTIVATED_SQL),
        (CLOSED, CLOSED_SQL),
    ] {
        let statement = planned(kind, "identity.account-", json!({ "accountId": [7] }));
        assert_eq!(statement.sql, sql);
        assert_eq!(statement.values, vec![s(""), s(AT)]);
    }
}

/// `String.prototype.replace` with a string removes its first occurrence
/// wherever it is, and keeps a stream without it whole.
#[test]
fn the_account_id_is_the_stream_less_its_first_prefix() {
    for (stream, account) in [
        ("identity.accounts-a", "identity.accounts-a"),
        ("other.identity.account-a", "other.a"),
        ("identity.account-identity.account-a", "identity.account-a"),
        ("Identity.account-a", "Identity.account-a"),
        ("", ""),
    ] {
        assert_eq!(
            planned(CLOSED, stream, json!({})).values[0].as_deref(),
            Some(account),
            "{stream}"
        );
    }
}

#[test]
fn other_types_pass_by() {
    for kind in [
        "identity.account.email-verified",
        "identity.shipping-address.added",
        "commercial-terms.agreement.accepted",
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
fn an_array_or_object_bind_stalls() {
    let cases = [
        (CREATED, json!({ "accountId": ["a"] }), "accountId"),
        (
            CREATED,
            json!({ "accountType": { "b": 1, "a": 2 } }),
            "accountType",
        ),
        (PROFILE_UPDATED, json!({ "displayName": [] }), "displayName"),
        (
            FOUNDERS_WINDOW_OPENED,
            json!({ "foundersWindowEndsAt": {} }),
            "foundersWindowEndsAt",
        ),
    ];
    for (kind, data, member) in cases {
        assert_eq!(
            plan(&fact(kind, "identity.account-a", data)),
            Err(Stop::Bind(member)),
            "{kind}"
        );
    }
}
