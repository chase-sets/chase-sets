use super::*;
use serde_json::json;

const AT: &str = "2026-12-01T00:00:00.000Z";
const TENANT: &str = "tnt_1";

fn fact(kind: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: "identity.account-capability-acc_1".into(),
        version: 4,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: AT.into(),
        occurred_at: AT.into(),
        trace_id: None,
    }
}

fn payload() -> Map<String, Value> {
    json!({
        "tenantId": TENANT,
        "accountId": "acc_1",
        "capabilityKey": "support.evidence.any-case",
        "assignmentId": "asg_1",
        "version": 3,
    })
    .as_object()
    .unwrap()
    .clone()
}

fn with(name: &str, value: Option<Value>) -> Value {
    let mut data = payload();
    match value {
        Some(value) => data.insert(name.into(), value),
        None => data.remove(name),
    };
    Value::Object(data)
}

fn planned(kind: &str, data: Value, tenant: &str) -> Result<Option<Statement>, Stop> {
    match assignment(&fact(kind, data))? {
        Some(assignment) => statement(&assignment, tenant, AT).map(Some),
        None => Ok(None),
    }
}

fn s(text: &str) -> Option<String> {
    Some(text.to_owned())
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

/// Auth declares a replay-only group over the one table, with no revision of
/// its own, and registers the projection's own handlers.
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
    assert!(subscriptions[0].get("subscriptionName").is_none());
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    assert!(subscriptions[0].get("streamPrefixes").is_none());
    assert!(subscriptions[0].get("filterToEventTypes").is_none());
    let index = include_str!("../../../../index.ts");
    assert_eq!(
        index
            .matches("        \"identity.auth-identity-account-capability-projection\": () =>\n          buildAuthIdentityAccountCapabilityProjectionHandlers(services.db),")
            .count(),
        1
    );
}

/// The upsert is the incumbent's text, byte for byte.
#[test]
fn the_upsert_is_the_incumbents() {
    let source = include_str!("../../identity-projection.ts");
    let start = source
        .find("`INSERT INTO auth_identity_account_capabilities")
        .unwrap();
    let end = start + 1 + source[start + 1..].find('`').unwrap();
    assert_eq!(&source[start + 1..end], ASSIGNMENT_SQL);
}

#[test]
fn a_grant_and_a_revoke_upsert_the_assignment() {
    for (kind, status) in [(GRANTED, "granted"), (REVOKED, "revoked")] {
        assert_eq!(
            planned(kind, Value::Object(payload()), TENANT),
            Ok(Some(Statement {
                sql: ASSIGNMENT_SQL,
                values: vec![
                    s(TENANT),
                    s("acc_1"),
                    s("support.evidence.any-case"),
                    s("asg_1"),
                    s("3"),
                    s(status),
                    s(AT),
                ],
            }))
        );
    }
}

#[test]
fn another_type_writes_nothing_and_a_non_object_stalls() {
    assert_eq!(
        planned("identity.account.created", json!([]), TENANT),
        Ok(None)
    );
    for data in [json!([]), json!("x"), json!(null), json!(1)] {
        assert_eq!(planned(GRANTED, data, TENANT), Err(Stop::Data));
    }
}

/// Every field the parse reads must be a string, or the handler throws.
#[test]
fn a_missing_or_non_string_field_throws() {
    for name in ["tenantId", "accountId", "capabilityKey", "assignmentId"] {
        for value in [
            None,
            Some(json!(null)),
            Some(json!(1)),
            Some(json!(true)),
            Some(json!(["x"])),
            Some(json!({"x": 1})),
        ] {
            assert_eq!(
                planned(REVOKED, with(name, value.clone()), TENANT),
                Err(Stop::Poison),
                "{name} {value:?}"
            );
        }
    }
    // An empty string is a string.
    assert!(planned(GRANTED, with("accountId", Some(json!(""))), TENANT).is_ok());
}

/// `Number.isSafeInteger(version) && version >= 1` on the double JSON.parse
/// reads, bound as `String(version)`.
#[test]
fn the_version_is_a_safe_integer_of_at_least_one() {
    let bound = |value: Value| match planned(GRANTED, with("version", Some(value)), TENANT) {
        Ok(Some(statement)) => Ok(statement.values[4].clone().unwrap()),
        Ok(None) => panic!("none"),
        Err(stop) => Err(stop),
    };
    assert_eq!(bound(json!(1)), Ok("1".into()));
    assert_eq!(bound(json!(1.0)), Ok("1".into()));
    assert_eq!(bound(json!(2147483648_i64)), Ok("2147483648".into()));
    assert_eq!(
        bound(json!(9_007_199_254_740_991_i64)),
        Ok("9007199254740991".into())
    );
    for value in [
        json!(0),
        json!(-1),
        json!(0.5),
        json!(1.5),
        json!(9_007_199_254_740_992_i64),
        // Read as 2^53 by JSON.parse.
        json!(9_007_199_254_740_993_u64),
        json!(1e300),
        json!("1"),
        json!(null),
        json!(true),
    ] {
        assert_eq!(bound(value.clone()), Err(Stop::Poison), "{value}");
    }
    assert_eq!(
        planned(GRANTED, with("version", None), TENANT),
        Err(Stop::Poison)
    );
}

/// `tenantId !== eventTenantId` throws, by exact string comparison.
#[test]
fn a_tenant_other_than_the_events_throws() {
    for tenant in ["tnt_2", "TNT_1", "tnt_1 ", ""] {
        assert_eq!(
            planned(GRANTED, Value::Object(payload()), tenant),
            Err(Stop::Poison),
            "{tenant}"
        );
    }
}
