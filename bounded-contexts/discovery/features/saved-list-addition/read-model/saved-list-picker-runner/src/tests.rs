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
        "SELECT g.active_generation FROM event_projection_group_generations g JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE g.target_context_name='discovery' AND g.projection_name='discovery-saved-list-picker-projection' AND r.projection_revision=1 AND g.state='active' AND g.rebuilding_generation IS NULL FOR SHARE OF g,r"
    );
    // Recovery rebuilds this group by replay alone (Projection::RESET is ReplayOnly).
    let group = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["projectionName"] == REPLAY.projection)
        .unwrap();
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(
        group
            .get("projectionRevision")
            .and_then(|r| r.as_u64())
            .unwrap_or(1),
        u64::from(REPLAY.revision)
    );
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
    assert_eq!(KEY, format!("{PROJECTION}:collections:v1"));
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
}

fn fact(kind: &str, version: i64, payload: serde_json::Value) -> envelope::Fact {
    envelope::Fact {
        id: "fact".into(),
        stream: "collections.saved-list-fixture".into(),
        version,
        position: 9_007_199_254_740_993,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.001Z".into(),
        trace_id: None,
    }
}

#[test]
fn every_subscribed_fact_plans_one_statement_and_keeps_bigint_identity() {
    let payload = json!({
        "ownerAccountId": "owner", "title": "title", "createdAt": "2026-01-01T00:00:00Z",
        "changedAt": "2026-01-02T00:00:00Z", "archivedAt": "2026-01-03T00:00:00Z",
        "addedAt": "2026-01-04T00:00:00Z", "lineId": "line", "trackedQuantity": 2
    });
    for kind in EVENT_TYPES {
        let f = fact(kind, 3, payload.clone());
        assert_eq!(
            f.application_identity().global_position,
            9_007_199_254_740_993
        );
        let event = envelope::event(&f).unwrap();
        assert!(envelope::statement(&event).unwrap().is_some(), "{kind}");
    }
}

#[test]
fn refuses_what_the_incumbent_bind_would_reject() {
    // A version outside int4 fails the incumbent's list_version bind, and a
    // fractional quantity fails its int4 bind.
    assert!(envelope::event(&fact(EVENT_TYPES[0], i64::from(i32::MAX) + 1, json!({}))).is_err());
    let f = fact(
        "collections.saved-list.line-added",
        3,
        json!({"lineId": "line", "addedAt": "now", "trackedQuantity": 2.5}),
    );
    let event = envelope::event(&f).unwrap();
    assert!(envelope::statement(&event).is_err());
}
