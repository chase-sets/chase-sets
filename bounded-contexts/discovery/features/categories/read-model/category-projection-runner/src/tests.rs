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
    assert!(REPLAY.valid());
    assert_eq!(sub["subscriptionVersion"], REPLAY.version);
    assert_eq!(sub["sourceContextName"], REPLAY.source);
    assert_eq!(sub["projectionName"], REPLAY.projection);
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
    assert_eq!(REPLAY.pass_timeout, Duration::from_secs(40));
    assert_eq!(
        REPLAY.begin_sql(),
        "BEGIN; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='8s'"
    );
    assert_eq!(
        REPLAY.generation_sql().unwrap(),
        "SELECT g.active_generation FROM event_projection_group_generations g JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE g.target_context_name='discovery' AND g.projection_name='discovery-category-projection' AND r.projection_revision=1 AND g.state='active' AND g.rebuilding_generation IS NULL FOR SHARE OF g,r"
    );
    assert_eq!(
        REPLAY.rebuilding_generation_sql().unwrap(),
        "SELECT g.rebuilding_generation FROM event_projection_group_generations g WHERE g.target_context_name='discovery' AND g.projection_name='discovery-category-projection' AND g.state='rebuilding' AND g.target_projection_revision=1 FOR SHARE OF g"
    );
    // Recovery rebuilds this group by replay alone (Projection::REPLAY_ONLY_RECOVERY).
    let group = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["projectionName"] == REPLAY.projection)
        .unwrap();
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group.get("projectionRevision").and_then(|r| r.as_u64()).unwrap_or(1), u64::from(REPLAY.revision));
    #[cfg(feature = "native-postgres")]
    {
        use chase_sets_projection_runner::postgres::Projection;
        assert!(<postgres::Category as Projection>::REPLAY_ONLY_RECOVERY);
    }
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
    assert!(envelope::plan(&f).is_ok());
    f.payload = json!({"categoryId":1});
    assert!(envelope::plan(&f).is_err());
}
