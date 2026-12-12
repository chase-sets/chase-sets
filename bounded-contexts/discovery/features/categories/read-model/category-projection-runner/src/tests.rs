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
