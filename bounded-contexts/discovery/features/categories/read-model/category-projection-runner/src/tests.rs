use super::*;
use chase_sets_bounded_context_runtime::SubscriptionEvent;
use serde_json::json;

#[test]
fn binds_the_registered_manifest_and_checkpoint() {
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    fn find(v: &serde_json::Value) -> Option<&serde_json::Value> {
        if v.get("subscriptionName").and_then(|s| s.as_str()) == Some(SUBSCRIPTION) {
            return Some(v);
        }
        v.as_array()
            .and_then(|a| a.iter().find_map(find))
            .or_else(|| v.as_object().and_then(|o| o.values().find_map(find)))
    }
    let sub = find(&manifest).unwrap();
    let mut actual: Vec<_> = sub["eventTypes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut expected = EVENT_TYPES;
    actual.sort();
    expected.sort();
    assert_eq!(actual, expected);
    assert_eq!(KEY, format!("{PROJECTION}:catalog:v2"));
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
}

#[test]
fn keeps_bigint_identity_and_does_not_coerce_a_malformed_assignment() {
    let mut f = envelope::Fact {
        id: "fact".into(),
        stream: "catalog.item-fixture".into(),
        version: 2,
        position: 9_007_199_254_740_993,
        kind: "catalog.catalog-item.category-assigned".into(),
        payload: json!({"categoryId":"fixture"}),
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
    };
    assert_eq!(
        f.application_identity().global_position,
        9_007_199_254_740_993
    );
    assert!(f.plan().is_ok());
    f.payload = json!({"categoryId":1});
    assert!(f.plan().is_err());
}

#[test]
fn quarantines_every_confirmed_rejection_the_incumbent_does_not_retry() {
    use chase_sets_bounded_context_runtime::SubscriptionHandlerFailureKind::{
        Permanent, Transient,
    };
    // infrastructure/event-core-postgres/types.ts: POSTGRES_RETRYABLE_TRANSIENT_CODES
    // plus isPgConnectionLevelError; subscriptions.ts poisons every other rejection.
    for (code, message, expected) in [
        ("23514", "check constraint violated", Permanent),
        ("23505", "duplicate key", Permanent),
        ("P0001", "raised", Permanent),
        ("22003", "numeric field overflow", Permanent),
        ("22001", "value too long", Permanent),
        ("54000", "index row size exceeds maximum", Permanent),
        ("42501", "permission denied", Permanent),
        ("25P02", "current transaction is aborted", Permanent),
        ("40001", "could not serialize access", Transient),
        ("40P01", "deadlock detected", Transient),
        ("55P03", "could not obtain lock", Transient),
        (
            "57014",
            "canceling statement due to statement timeout",
            Transient,
        ),
        ("08006", "connection failure", Transient),
        (
            "57P01",
            "terminating connection due to administrator command",
            Transient,
        ),
        (
            "25P03",
            "terminating connection due to idle-in-transaction timeout",
            Transient,
        ),
        (
            "57P05",
            "terminating connection due to idle-session timeout",
            Transient,
        ),
    ] {
        assert_eq!(rejection_kind(code, message), expected, "{code}");
    }
}
