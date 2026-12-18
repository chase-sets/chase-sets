use super::*;
use serde_json::json;

const OCCURRED: &str = "2026-12-01T00:00:00.000Z";

fn fact(kind: &str, stream: &str, payload: Value) -> Fact {
    Fact {
        id: "evt_1".into(),
        stream: stream.into(),
        version: 3,
        position: 9,
        kind: kind.into(),
        payload,
        recorded_at: "2026-12-02T00:00:00.000Z".into(),
        occurred_at: OCCURRED.into(),
        trace_id: None,
    }
}

fn values(kind: &str, stream: &str, payload: Value) -> Option<Vec<Option<String>>> {
    statement(&fact(kind, stream, payload))
        .unwrap()
        .map(|s| s.values)
}

#[test]
fn the_replay_names_the_incumbent_group() {
    assert!(REPLAY.valid());
    assert_eq!(
        REPLAY.checkpoint,
        format!("{PROJECTION}:{}:v{}", REPLAY.source, REPLAY.version)
    );
    assert_eq!(
        REPLAY.lease,
        format!("projection-group:{}.{PROJECTION}", REPLAY.target)
    );
}

/// The replay is the incumbent subscription as Inventory's worker graph
/// declares it, so a change there fails here.
#[test]
fn the_replay_matches_the_worker_graph_contract() {
    let contract: Value = serde_json::from_str(include_str!(
        "../../../../../tests/worker-graph.contract.json"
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
    assert_eq!(s["handlers"].as_object().map(|h| h.len()), Some(6));
}

/// The incumbent group truncates its two owned tables, with no linked reset,
/// and its subscription is the manifest's Marketplace one.
#[test]
fn the_group_declares_its_reset_and_tables() {
    let context: Value = serde_json::from_str(include_str!("../../../../../context.json")).unwrap();
    let groups: Vec<&Value> = context["projectionGroups"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|g| g["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0]["resetStrategy"], json!("truncate-owned-tables"));
    assert_eq!(groups[0]["ownedTables"], json!(OWNED_TABLES));
    assert_eq!(groups[0]["sourceContextNames"], json!([REPLAY.source]));
    assert!(groups[0].get("projectionRevision").is_none());
    assert_eq!(REPLAY.revision, 1);
    assert_eq!(
        TRUNCATE,
        format!("TRUNCATE TABLE {}", OWNED_TABLES.join(", "))
    );
    let subscriptions: Vec<&Value> = context["eventSubscriptions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|s| s["projectionName"] == json!(PROJECTION))
        .collect();
    assert_eq!(subscriptions.len(), 1);
    assert_eq!(subscriptions[0]["sourceContextName"], json!(REPLAY.source));
    assert_eq!(
        subscriptions[0]["subscriptionVersion"],
        json!(REPLAY.version)
    );
    assert_eq!(subscriptions[0]["eventTypes"], json!(EVENT_TYPES));
    let index = include_str!("../../../../../index.ts");
    let linked = index
        .split("const linkedReadModelResets")
        .nth(1)
        .and_then(|rest| rest.split("};").next())
        .unwrap();
    assert!(!linked.contains(PROJECTION));
}

#[test]
fn a_created_listing_binds_its_listing_item_and_account() {
    let planned = statement(&fact(
        CREATED,
        "marketplace.listing-lst_1",
        json!({"listingId": "lst_1", "inventoryItemId": "itm_1", "accountId": 42, "title": ["ignored"]}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, LISTING);
    assert_eq!(
        planned.values,
        vec![
            Some("lst_1".into()),
            Some("itm_1".into()),
            Some("42".into())
        ]
    );
    assert_eq!(
        values(CREATED, "x", json!({})),
        Some(vec![None, None, None])
    );
}

#[test]
fn a_publication_is_active_at_its_published_time() {
    let planned = statement(&fact(
        PUBLISHED,
        "marketplace.listing-lst_s",
        json!({"listingId": "lst_p", "publishedAt": "2026-12-05T00:00:00.000Z"}),
    ))
    .unwrap()
    .unwrap();
    assert_eq!(planned.sql, STATE);
    assert_eq!(
        planned.values,
        vec![
            Some("evt_1".into()),
            Some("lst_p".into()),
            Some("3".into()),
            Some("active".into()),
            Some("2026-12-05T00:00:00.000Z".into()),
        ]
    );
    // An empty historical publication takes the listing from its stream and
    // the event's occurrence time.
    assert_eq!(
        values(PUBLISHED, "marketplace.listing-lst_s", json!({})),
        Some(vec![
            Some("evt_1".into()),
            Some("lst_s".into()),
            Some("3".into()),
            Some("active".into()),
            Some(OCCURRED.into()),
        ])
    );
    assert_eq!(
        values(
            PUBLISHED,
            "marketplace.listing-lst_s",
            json!({"listingId": null, "publishedAt": null})
        )
        .unwrap()[1..=4],
        [
            Some("lst_s".into()),
            Some("3".into()),
            Some("active".into()),
            Some(OCCURRED.into()),
        ]
    );
}

#[test]
fn other_transitions_are_inactive_from_the_stream_and_ignore_the_payload() {
    for kind in [PAUSED, AUTO_UNLISTED, OPERATOR_UNLISTED, WITHDRAWN] {
        assert_eq!(
            values(
                kind,
                "marketplace.listing-lst_s",
                json!({"listingId": "lst_p", "publishedAt": {"x": 1}})
            ),
            Some(vec![
                Some("evt_1".into()),
                Some("lst_s".into()),
                Some("3".into()),
                Some("inactive".into()),
                Some(OCCURRED.into()),
            ]),
            "{kind}"
        );
    }
}

/// `if (!listingId) return null`: a falsy payload listing, or no listing
/// stream, writes nothing; a truthy non-string binds as node-postgres would.
#[test]
fn a_listing_follows_javascript_truthiness() {
    for falsy in [json!(""), json!(0), json!(-0.0), json!(false)] {
        assert_eq!(
            values(
                PUBLISHED,
                "marketplace.listing-lst_s",
                json!({ "listingId": falsy })
            ),
            None
        );
    }
    assert_eq!(values(PUBLISHED, "marketplace.offer-o", json!({})), None);
    assert_eq!(values(PAUSED, "marketplace.listing-", json!({})), None);
    assert_eq!(values(WITHDRAWN, "other.listing-lst", json!({})), None);
    assert_eq!(
        values(PUBLISHED, "x", json!({"listingId": 7.0})).unwrap()[1],
        Some("7".into())
    );
    assert_eq!(
        values(PUBLISHED, "x", json!({"listingId": true})).unwrap()[1],
        Some("true".into())
    );
    assert_eq!(
        statement(&fact(PUBLISHED, "x", json!({"listingId": ["a"]}))),
        Err(Refusal::ArrayBind("listingId"))
    );
    assert_eq!(
        statement(&fact(PUBLISHED, "x", json!({"listingId": {}}))),
        Err(Refusal::ObjectBind("listingId"))
    );
    // A falsy listing writes nothing before the time is read.
    assert_eq!(
        statement(&fact(
            PUBLISHED,
            "x",
            json!({"listingId": "", "publishedAt": []})
        )),
        Ok(None)
    );
    assert_eq!(
        statement(&fact(
            PUBLISHED,
            "marketplace.listing-l",
            json!({"publishedAt": [1]})
        )),
        Err(Refusal::ArrayBind("publishedAt"))
    );
    assert_eq!(
        values(
            PUBLISHED,
            "marketplace.listing-l",
            json!({"publishedAt": 5})
        )
        .unwrap()[4],
        Some("5".into())
    );
}

#[test]
fn a_non_object_payload_stalls_and_other_types_write_nothing() {
    assert_eq!(
        statement(&fact(PAUSED, "marketplace.listing-l", json!("text"))),
        Err(Refusal::Data)
    );
    assert_eq!(
        statement(&fact(CREATED, "marketplace.listing-l", json!([]))),
        Err(Refusal::Data)
    );
    assert_eq!(
        statement(&fact(
            "marketplace.listing.price-changed",
            "marketplace.listing-l",
            json!("text")
        )),
        Ok(None)
    );
}
