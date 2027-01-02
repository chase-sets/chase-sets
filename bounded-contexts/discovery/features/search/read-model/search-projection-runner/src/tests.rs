use super::*;
use chase_sets_discovery_search_projection::Write;
use serde_json::{Value, json};

#[test]
fn binds_the_incumbent_subscription_and_generation() {
    let manifest: Value =
        serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let sub = manifest["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["subscriptionName"] == SUBSCRIPTION)
        .unwrap();
    let group = manifest["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["projectionName"] == PROJECTION)
        .unwrap();
    assert!(REPLAY.valid());
    assert_eq!(manifest["contextName"], REPLAY.target);
    assert_eq!(sub["sourceContextName"], REPLAY.source);
    assert_eq!(sub["projectionName"], REPLAY.projection);
    assert_eq!(sub["subscriptionVersion"], REPLAY.version);
    assert_eq!(sub["eventTypes"], json!(EVENT_TYPES.as_slice()));
    assert_eq!(sub["batchSize"], 100);
    assert_eq!(sub["checkpointBatchSize"], REPLAY.checkpoint_stride.get());
    let Cascades::Bounded { budget } = REPLAY.cascades else {
        panic!("unbounded")
    };
    assert_eq!(budget.get(), 500);
    assert_eq!(sub["projectionCascadeChunkSize"], budget.get());
    assert_eq!(group["projectionRevision"], REPLAY.revision);
    assert_eq!(group["resetStrategy"], "generation-cutover");
    assert_eq!(KEY, "discovery-search-item-projection:catalog:v9");
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
    assert_eq!(REPLAY.statement_seconds.get(), 5);
    assert_eq!(REPLAY.pass_timeout, Duration::from_secs(40));
    assert!(REPLAY.generation_sql().unwrap().contains(
        "r.projection_revision=2 AND g.state='active' AND g.rebuilding_generation IS NULL FOR SHARE"
    ));
}

#[test]
fn retains_exact_positions_and_stream_derived_ids() {
    let mut row = envelope::Fact {
        id: "fact".into(),
        stream: "catalog.category-series".into(),
        version: 2,
        position: 9_007_199_254_740_993,
        kind: "catalog.category.revised".into(),
        payload: json!({"name":"Series"}),
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.001Z".into(),
        trace_id: None,
    };
    let plan = envelope::plan(&row).unwrap();
    assert_eq!(plan.id, "series");
    assert!(
        matches!(plan.write, Write::UpsertCategory { position, .. } if position == row.position)
    );
    row.kind = "catalog.catalog-item.category-assigned".into();
    row.stream = "catalog.item-card".into();
    row.payload = json!({"categoryId":"series"});
    assert_eq!(envelope::plan(&row).unwrap().id, "card");
    row.payload = json!({});
    assert!(envelope::plan(&row).is_err());
}

#[test]
fn only_sound_rules_take_over_a_refresh() {
    let fact = |kind: &str, payload: Value| envelope::Fact {
        id: "fact".into(),
        stream: "catalog.blueprint-print".into(),
        version: 2,
        position: 7,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.001Z".into(),
        trace_id: None,
    };
    let kind = "catalog.blueprint.dimensions-set";
    let rules = json!({"dimensionRules": [{"dimensionId": "d", "allowedOptionIds": ["o"]}]});
    assert!(envelope::sets_rules(&fact(kind, rules.clone())));
    for payload in [
        json!({}),
        json!({"dimensionRules": [null]}),
        json!({"dimensionRules": [{"dimensionId": 7}]}),
        json!({"dimensionRules": [{"dimensionId": "a\u{0}b"}]}),
    ] {
        assert!(!envelope::sets_rules(&fact(kind, payload)));
    }
    let mut revised = rules;
    revised["name"] = json!("Print");
    assert!(!envelope::sets_rules(&fact(
        "catalog.blueprint.revised",
        revised
    )));
}
