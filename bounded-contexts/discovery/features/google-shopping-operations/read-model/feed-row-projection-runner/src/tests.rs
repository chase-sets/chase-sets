use super::*;
use chase_sets_bounded_context_runtime::SubscriptionEvent;
use serde_json::{Value, json};

#[test]
fn binds_the_registered_manifest_and_checkpoint() {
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
    // The incumbent reads batches of 100 by default and declares checkpoints of
    // 100 with the same 500-listing cascade chunk as this runner. Declaring both
    // bounds its cascades in multi-event batches too, so both writers refresh one
    // budget of an item's listings per event under the same cursor.
    assert_eq!(
        sub["checkpointBatchSize"],
        json!(REPLAY.checkpoint_stride.get())
    );
    for absent in [
        "batchSize",
        "streamPrefixes",
        "handlerKind",
        "inlineApply",
    ] {
        assert!(sub.get(absent).is_none(), "{absent}");
    }
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    let Cascades::Bounded { budget } = REPLAY.cascades else {
        panic!("unbounded")
    };
    assert_eq!(budget.get(), 500);
    assert_eq!(sub["projectionCascadeChunkSize"], json!(budget.get()));
    assert!(group.get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(group["resetStrategy"], "replay-only");
    assert_eq!(group["sourceContextNames"], json!([REPLAY.source]));
    assert_eq!(KEY, format!("{PROJECTION}:catalog:v2"));
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
    assert_eq!(REPLAY.pass_timeout, Duration::from_secs(40));
    assert_eq!(
        REPLAY.begin_sql(),
        "BEGIN; SET LOCAL statement_timeout='5s'; SET LOCAL idle_in_transaction_session_timeout='8s'"
    );
    assert_eq!(
        REPLAY.generation_sql().unwrap(),
        "SELECT g.active_generation FROM event_projection_group_generations g JOIN event_projection_group_revisions r USING(target_context_name,projection_name) WHERE g.target_context_name='discovery' AND g.projection_name='discovery-google-shopping-feed-row-projection' AND r.projection_revision=1 AND g.state='active' AND g.rebuilding_generation IS NULL FOR SHARE OF g,r"
    );
}

fn fact(kind: &str, stream: &str, payload: Value) -> envelope::Fact {
    envelope::Fact {
        id: "fact".into(),
        stream: stream.into(),
        version: 2,
        position: 9_007_199_254_740_993,
        kind: kind.into(),
        payload,
        recorded_at: "2026-01-01T00:00:00.001Z".into(),
        occurred_at: "2026-01-01T00:00:00.001Z".into(),
        trace_id: None,
    }
}

#[test]
fn plans_every_subscribed_fact_from_its_stream_or_payload_at_its_recorded_time() {
    let payload = json!({"itemId": "created-item", "catalogItemId": "resolved-item"});
    for kind in EVENT_TYPES {
        let f = fact(kind, "catalog.item-card", payload.clone());
        assert_eq!(
            f.application_identity().global_position,
            9_007_199_254_740_993
        );
        let plan = envelope::plan(&f).unwrap();
        let expected = match kind {
            "catalog.catalog-item.created" => "created-item",
            "catalog.catalog-item.display-identity-resolved" => "resolved-item",
            _ => "card",
        };
        assert_eq!(plan.catalog_item_id, expected, "{kind}");
        assert_eq!(plan.requested_at, "2026-01-01T00:00:00.001Z");
    }
    // A stream outside the item prefix, or a payload id that is not text, refuses.
    assert!(envelope::plan(&fact(EVENT_TYPES[1], "catalog.category-card", json!({}))).is_err());
    assert!(
        envelope::plan(&fact(
            "catalog.catalog-item.created",
            "catalog.item-card",
            json!({"itemId": 3})
        ))
        .is_err()
    );
}
