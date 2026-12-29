use super::*;
use crate::decide::{Member, StoredMember};

fn group() -> Group {
    Group {
        context: "checkout",
        projection: "cart",
        revision: 4,
        reset: Reset::Truncate,
        members: [("orders:v1", "ordering"), ("offers:v1", "marketplace")]
            .map(|(checkpoint, source)| Member {
                checkpoint,
                source,
                event_types: &[],
                cascade_budget: 0,
            })
            .into(),
        awaits: &[],
    }
}

fn template() -> Value {
    let member = |key: &str, source: &str| {
        json!({
            "checkpointKey": key, "sourceContextName": source, "targetContextName": "checkout",
            "projectionName": "cart", "subscriptionName": "cart-from", "subscriptionVersion": 1,
            "processedEvents": 0, "state": "idle",
        })
    };
    json!({
        "projectionName": "cart", "handlerKind": "projection", "projectionRevision": 4,
        "targetContextName": "checkout", "ownedTables": ["checkout_carts"], "state": "behind",
        "subscriptions": [member("orders:v1", "ordering"), member("offers:v1", "marketplace")],
    })
}

fn at(position: i64) -> StoredMember {
    StoredMember {
        position: Some(position),
        marker: Some(position),
        ..StoredMember::default()
    }
}

fn stored(members: Vec<StoredMember>) -> Stored {
    Stored {
        revision: Some(4),
        state: Some("active".into()),
        active: Some(1),
        members,
        ..Stored::default()
    }
}

fn fill(stored: &Stored, heads: &[i64]) -> Value {
    let now = OffsetDateTime::from_unix_timestamp_nanos(1_798_419_723_045_000_000).unwrap();
    Template::new(&group(), template())
        .unwrap()
        .fill(&group(), stored, heads, now)
}

#[test]
fn a_caught_up_group_reads_as_the_typescript_status() {
    let status = fill(&stored(vec![at(7), at(9)]), &[7, 9]);
    assert_eq!(
        status,
        json!({
            "projectionName": "cart", "handlerKind": "projection", "projectionRevision": 4,
            "storedProjectionRevision": 4, "revisionStale": false, "recoveryRequired": false,
            "targetContextName": "checkout", "ownedTables": ["checkout_carts"],
            "initialized": true, "caughtUp": true, "state": "caught-up", "lastError": null,
            "outstandingEventCount": "0", "sourceLagEventCount": "0", "applicableLagEstimate": null,
            "blockedStreamCount": 0, "poisonEventCount": 0, "updatedAt": "2026-12-28T01:02:03.045Z",
            "subscriptions": [
                {
                    "checkpointKey": "orders:v1", "sourceContextName": "ordering",
                    "targetContextName": "checkout", "projectionName": "cart",
                    "subscriptionName": "cart-from", "subscriptionVersion": 1, "processedEvents": 0,
                    "initialized": true, "recoveryRequired": false, "lastGlobalPosition": "7",
                    "sourceHeadGlobalPosition": "7", "sourceLagEventCount": "0",
                    "applicableLagEstimate": null, "outstandingEventCount": "0",
                    "state": "caught-up", "lastError": null, "blockedStreamCount": 0,
                    "poisonEventCount": 0, "updatedAt": "2026-12-28T01:02:03.045Z",
                },
                {
                    "checkpointKey": "offers:v1", "sourceContextName": "marketplace",
                    "targetContextName": "checkout", "projectionName": "cart",
                    "subscriptionName": "cart-from", "subscriptionVersion": 1, "processedEvents": 0,
                    "initialized": true, "recoveryRequired": false, "lastGlobalPosition": "9",
                    "sourceHeadGlobalPosition": "9", "sourceLagEventCount": "0",
                    "applicableLagEstimate": null, "outstandingEventCount": "0",
                    "state": "caught-up", "lastError": null, "blockedStreamCount": 0,
                    "poisonEventCount": 0, "updatedAt": "2026-12-28T01:02:03.045Z",
                },
            ],
        })
    );
}

#[test]
fn a_group_behind_counts_what_is_outstanding() {
    let status = fill(&stored(vec![at(7), at(9)]), &[10, 8]);
    assert_eq!(status["state"], "behind");
    assert_eq!(status["caughtUp"], false);
    assert_eq!(status["outstandingEventCount"], "3");
    assert_eq!(status["subscriptions"][0]["state"], "behind");
    // The second source has grown since its head was read.
    assert_eq!(status["subscriptions"][1]["sourceHeadGlobalPosition"], "9");
}

#[test]
fn a_blocked_stream_degrades_the_group() {
    let blocked = StoredMember {
        blocked: 2,
        poison: 1,
        ..at(9)
    };
    let stored = stored(vec![at(7), blocked]);
    let status = fill(&stored, &[7, 9]);
    assert_eq!(status["state"], "degraded");
    assert_eq!(status["caughtUp"], false);
    assert_eq!(status["blockedStreamCount"], 2);
    assert_eq!(status["poisonEventCount"], 1);
    assert_eq!(status["subscriptions"][0]["state"], "caught-up");
    assert_eq!(status["subscriptions"][1]["state"], "degraded");
    assert_eq!(
        runner_state(&stored, 3),
        (
            "degraded",
            Some("Projection has 2 blocked stream(s) and 1 poison event(s).".into())
        )
    );
}

#[test]
fn a_lost_marker_reads_as_nothing_applied() {
    let lost = StoredMember {
        marker: None,
        ..at(9)
    };
    let status = fill(&stored(vec![at(7), lost]), &[7, 9]);
    assert_eq!(status["recoveryRequired"], true);
    assert_eq!(status["initialized"], false);
    assert_eq!(status["subscriptions"][1]["lastGlobalPosition"], "0");
    assert_eq!(status["subscriptions"][1]["recoveryRequired"], true);
    assert_eq!(status["subscriptions"][0]["initialized"], true);
}

#[test]
fn a_status_of_another_group_is_refused() {
    for (field, value) in [
        ("projectionName", json!("other")),
        ("targetContextName", json!("ordering")),
        ("projectionRevision", json!(5)),
        ("subscriptions", json!([])),
    ] {
        let mut status = template();
        status[field] = value;
        assert!(Template::new(&group(), status).is_none(), "{field}");
    }
    let mut status = template();
    status["subscriptions"][1]["checkpointKey"] = json!("orders:v1");
    assert!(Template::new(&group(), status).is_none());
    assert!(Template::new(&group(), json!("cart")).is_none());
}

#[test]
fn a_confirmed_pass_runs_or_is_caught_up() {
    let stored = stored(vec![at(7), at(9)]);
    assert_eq!(runner_state(&stored, 3), ("running", None));
    assert_eq!(runner_state(&stored, 0), ("caught-up", None));
}
