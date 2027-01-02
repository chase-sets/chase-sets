use super::*;
use serde_json::json;

fn find<'a>(v: &'a serde_json::Value, key: &str, name: &str) -> Option<&'a serde_json::Value> {
    if v.get(key).and_then(|s| s.as_str()) == Some(name) {
        return Some(v);
    }
    v.as_array()
        .and_then(|a| a.iter().find_map(|v| find(v, key, name)))
        .or_else(|| {
            v.as_object()
                .and_then(|o| o.values().find_map(|v| find(v, key, name)))
        })
}

#[test]
fn binds_the_registered_manifest_contract_and_checkpoint() {
    let manifest: serde_json::Value =
        serde_json::from_str(include_str!("../../../../context.json")).unwrap();
    let contract: serde_json::Value =
        serde_json::from_str(include_str!("../../../../tests/worker-graph.contract.json")).unwrap();
    let runner = find(&contract["runners"], "subscriptionName", SUBSCRIPTION).unwrap();
    assert!(REPLAY.valid());
    assert_eq!(runner["subscriptionVersion"], REPLAY.version);
    assert_eq!(runner["sourceContextName"], REPLAY.source);
    assert_eq!(runner["targetContextName"], REPLAY.target);
    assert_eq!(runner["projectionName"], REPLAY.projection);
    let mut actual: Vec<_> = runner["eventTypes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap())
        .collect();
    let mut handled: Vec<_> = runner["handlers"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    let mut expected = EVENT_TYPES;
    actual.sort();
    handled.sort();
    expected.sort();
    assert_eq!(actual, expected);
    // Every subscribed type has a handler, so the unfiltered handler map adds nothing.
    assert_eq!(handled, expected);
    assert_eq!(runner["checkpointKey"], KEY);
    assert_eq!(runner["errorPolicy"], "strict-per-stream");
    assert_eq!(runner["checkpointBatchSize"], 100);
    assert_eq!(runner["inlineApply"], false);
    assert_eq!(runner["streamPrefixes"], "<undefined>");
    assert_eq!(REPLAY.checkpoint_stride.get(), 100);
    assert!(matches!(REPLAY.cascades, Cascades::Disabled));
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
    assert_eq!(LEASE, format!("projection-group:discovery.{PROJECTION}"));
}

#[test]
fn drops_facts_outside_the_window_and_unreadable_times() {
    assert_eq!(WINDOW_MS, 300_000);
    let at = "2026-12-16T12:00:00.000Z";
    let recorded = 1_797_422_400_000;
    assert!(within_window(at, recorded));
    assert!(within_window(at, recorded + WINDOW_MS - 1));
    assert!(!within_window(at, recorded + WINDOW_MS));
    // A recorded time ahead of the clock is inside, as a negative age is.
    assert!(within_window(at, recorded - 60_000));
    assert!(!within_window("not a time", recorded));
}

#[test]
fn reads_the_listing_id_only_from_a_listing_stream() {
    assert_eq!(listing_id("marketplace.listing-lst_1"), Some("lst_1"));
    assert_eq!(listing_id("marketplace.listing-"), Some(""));
    assert_eq!(listing_id("marketplace.offer-off_1"), None);
}

#[test]
fn builds_the_incumbent_patch_in_its_key_order() {
    let visible = topics("lst_1", "cat_1", true);
    assert_eq!(visible, ["listing:lst_1", "item:cat_1"]);
    assert_eq!(topics("lst_1", "cat_1", false), ["listing:lst_1"]);
    assert_eq!(
        patch(&visible, "lst_1", "cat_1").to_string(),
        r#"{"kind":"projection.patch","context":"discovery","projection":"discovery-listing-photo-projection","topics":["listing:lst_1","item:cat_1"],"changes":[{"op":"summary","entity":"discovery.listingPhotos","id":"lst_1","value":{"listing_id":"lst_1","catalog_catalog_item_id":"cat_1"}}]}"#
    );
}
