//! The statements and limits this job has its own copy of.
use super::{DOMAIN_TS, flat};
use crate::postgres::{
    BEGIN, ListingComparison, PARALLEL,
    store::{
        AGAIN, CHECK, CLAIM, EVERY, FOLLOW, FORGET, FOUND, LIMITED, LOOK, LOOK_AGAIN, PAUSE,
        PER_PASS, SALES, SAME,
    },
};
use chase_sets_channels_ebay_listing_check_runner::matching::Scan;
use serde_json::json;
use std::time::Duration;

const READ_MODEL_TS: &str = include_str!("../../../../read-model/outside-changes.ts");
const CHECKS_TS: &str = include_str!("../../../../read-model/new-listings.ts");
const JOBS_TS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");

/// The incumbent's statements with their shared parts filled in.
fn statements() -> String {
    let mut text = flat(READ_MODEL_TS);
    for name in [
        "keySql",
        "beingSentSql",
        "managedLinkSql",
        "sameListingSql",
        "nothingFound",
        "again",
    ] {
        let rest = text.split_once(&format!("const {name} = ")).expect(name).1;
        let quote = rest.chars().next().unwrap();
        let value = rest[1..].split_once(quote).unwrap().0.to_owned();
        text = text.replace(&format!("${{{name}}}"), &value);
    }
    text
}

#[test]
fn the_statements_are_the_incumbents() {
    let text = statements();
    for sql in [
        FOLLOW, CLAIM, LOOK_AGAIN, PAUSE, LOOK, SALES, SAME, FOUND, FORGET,
    ] {
        let sql = flat(sql).replace("::text::jsonb", "::jsonb");
        assert!(text.contains(&sql), "{sql}");
    }
    assert!(flat(CHECKS_TS).contains(CHECK));
}

#[test]
fn the_job_and_its_limits_are_the_incumbents() {
    assert!(flat(JOBS_TS).contains(
        "createScheduledJobRunner(\"channels.ebay-listing-comparison\", 60_000, controlPlane, () => ebayOutsideChanges.compareListings(),"
    ));
    let schedule = ListingComparison::SCHEDULE;
    assert_eq!(schedule.name, "channels.ebay-listing-comparison");
    assert!(schedule.valid());
    let limits = flat(DOMAIN_TS);
    for limit in [
        "everyMs: 360 * minute,",
        "againMs: 15 * minute,",
        "limitedMs: 60 * minute,",
        "perPass: 50,",
        "parallel: 5,",
    ] {
        assert!(limits.contains(limit), "{limit}");
    }
    assert_eq!((EVERY, AGAIN, LIMITED), (21_600.0, 900.0, 3_600.0));
    assert_eq!((PER_PASS, PARALLEL), (50, 5));
}

/// A listing begun last still has eBay's 15 seconds, and as long again to keep what was
/// found.
#[test]
fn a_pass_has_time_for_everything_it_begins() {
    let most = ListingComparison::SCHEDULE.pass_timeout;
    assert!(BEGIN + 2 * chase_sets_channels_ebay::CALLING <= most);
    assert!(most <= Duration::from_secs(75));
}

/// A check keeps what the incumbent wrote into it.
#[test]
fn a_check_is_written_back_whole() {
    let stored = json!({
        "connectionId": "c", "bindingId": "b", "setupGeneration": 1, "heldItems": ["i"],
        "heldProducts": [], "unidentified": false, "dismissed": ["d"], "proof": "p",
        "legacy": "complete", "adopted": ["1"],
        "assigned": [{
            "connectionId": "c", "bindingId": "b", "channelListingId": "l", "listingId": "li",
            "inventoryItemId": "i", "externalListingId": "1", "externalOfferId": "2",
            "variation": "v", "managed": true
        }]
    });
    let scan: Scan = serde_json::from_value(stored.clone()).unwrap();
    assert_eq!(serde_json::to_value(&scan).unwrap(), stored);
}
