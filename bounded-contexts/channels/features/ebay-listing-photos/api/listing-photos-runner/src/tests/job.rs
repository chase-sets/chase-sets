//! The statements and limits this job has its own copy of.
use super::{RUNTIME_TS, flat};
use crate::{
    listed::{Brought, Missed},
    postgres::{
        FORGET as FORGOTTEN_FOR, ListingPhotos,
        bring::{BEGIN, READ, WAITS, answered, wait},
        fetch::LIMIT,
        store::{CLAIM, FAIL, FINISH, FORGET, KEEP, LEASE_SECONDS, POSTPONE, SAVE, stock_draft},
    },
};
use chase_sets_channels_ebay_listing_label_runner::Reason;
use chase_sets_marketplace_listing_photos::studio::DRAWING;
use serde_json::{Value, json};
use std::time::Duration;

const STORE_TS: &str = include_str!("../../../../read-model/store.ts");
const JOBS_TS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");

fn found(source: &str, texts: &[&str]) {
    let source = flat(source);
    for text in texts {
        let text = flat(text);
        assert!(source.contains(&text), "{text}");
    }
}

#[test]
fn cards_are_claimed_and_forgotten_with_the_incumbents_statements() {
    // The lease is made in the statement here, so what follows it has another number.
    let claim = CLAIM
        .replace("$3", "$4")
        .replace("$2", "$3")
        .replace("$1", "$2")
        .replace("(SELECT gen_random_uuid())", "$1")
        .replace("lease_id::text AS lease", "lease_id AS lease");
    let (_, due) = STORE_TS.split_once("const due = `").unwrap();
    let (due, _) = due.split_once("`;").unwrap();
    let (_, known) = STORE_TS.split_once("const known = \"").unwrap();
    let (known, _) = known.split_once("\";").unwrap();
    let old = "photos.asked_at<now()-interval '90 days'";
    let store = STORE_TS
        .replace("${due}", due)
        .replace("${known}", known)
        .replace("${stockDraftSql}", stock_draft!())
        .replace("${oldPhotosSql}", old);
    let defined = format!("export const oldPhotosSql = \"{old}\";");
    let keep = KEEP.replace("::text::uuid", "");
    found(&store, &[&defined, &claim, FORGET, &keep]);
}

#[test]
fn a_card_changes_with_the_incumbents_statements() {
    let text = flat(STORE_TS);
    let (before, after) = (
        "UPDATE channels_ebay_listing_photos SET ",
        " WHERE connection_id=$1 AND listing_id=$2 AND lease_id=$3 AND due_at>clock_timestamp() RETURNING listing_id",
    );
    assert!(text.contains(&format!("{before}${{assignments}}{after}")));
    for sql in [SAVE, FINISH, FAIL, POSTPONE] {
        let sql = flat(sql)
            .replace("$3::text::uuid", "$3")
            .replace("$4::text::jsonb", "$4");
        let assignments = sql
            .strip_prefix(before)
            .unwrap()
            .strip_suffix(after)
            .unwrap();
        assert!(
            text.contains(&format!("\"{assignments}\"")),
            "{assignments}"
        );
    }
}

#[test]
fn the_job_and_its_limits_are_the_incumbents() {
    found(
        JOBS_TS,
        &[
            "workflowName: \"channels.ebay-listing-photos\", laneCount: 1, runLane: async () => ({ processed: await ebayListingPhotos.processListingPhotos(),",
        ],
    );
    let schedule = ListingPhotos::SCHEDULE;
    assert_eq!(schedule.name, "job:channels.ebay-listing-photos.lane-1");
    assert!(schedule.valid());
    found(
        RUNTIME_TS,
        &[
            "const leaseSeconds = 180;",
            "const readMs = 30_000;",
            "const waits = [60, 300, 1200] as const;",
            "const forgetMs = 10 * 60_000;",
            "reserveListingCensus(db, \"photos:\" + scope.bindingId, \"review\", {",
            "callsPerCheck: 1,",
        ],
    );
    assert_eq!((LEASE_SECONDS, WAITS), (180.0, [60.0, 300.0, 1200.0]));
    assert_eq!(READ, Duration::from_secs(30));
    assert_eq!(FORGOTTEN_FOR, Duration::from_secs(600));
}

/// What storage is given for the pictures of one photo, beside a transaction before and after.
const KEEPING: Duration = chase_sets_object_storage::LIMIT;

/// The last thing a pass begins ends before the pass must, and the cards are held for longer
/// than that takes.
#[test]
fn a_pass_has_time_for_everything_it_begins() {
    let most = ListingPhotos::SCHEDULE.pass_timeout;
    let rest = Duration::from_secs(10);
    assert!(BEGIN + LIMIT * 2 + rest <= most);
    assert!(BEGIN + DRAWING + KEEPING + rest <= most);
    assert!(READ + rest <= most);
    assert!(Duration::from_secs_f64(LEASE_SECONDS) > most * 2);
}

#[test]
fn a_card_waits_longer_after_each_try() {
    let waits = [0, 1, 2, 3, 4, 5].map(wait);
    assert_eq!(
        waits,
        [None, Some(60.0), Some(300.0), Some(1200.0), None, None]
    );
}

#[test]
fn an_answer_that_is_none_is_told_apart() {
    let none = json!({ "data": { "sellerListingSearch": { "activeListings": {
        "__typename": "SellerListings", "listings": [],
    } } } });
    assert_eq!(answered(200, &none, &["1"]), Ok(Default::default()));
    for (status, body, reason) in [
        (200, Value::Null, Reason::Unreadable),
        (400, Value::Null, Reason::Unreadable),
        (401, none.clone(), Reason::Unreadable),
        (429, none.clone(), Reason::Incomplete),
        (503, none, Reason::Incomplete),
    ] {
        assert_eq!(answered(status, &body, &["1"]), Err(reason), "{status}");
    }
}

/// Either runtime goes on from what the other kept, and the page shows it.
#[test]
fn what_came_is_kept_in_the_incumbents_shape() {
    found(
        RUNTIME_TS,
        &[
            "brought.push({ source, position, photoId: result.photoId });",
            "missed.push({ position, reason: result.outcome });",
        ],
    );
    let brought = Brought {
        source: "a".into(),
        position: 1,
        photo: "lpho_1".into(),
    };
    let text = r#"{"source":"a","position":1,"photoId":"lpho_1"}"#;
    assert_eq!(serde_json::to_string(&brought).unwrap(), text);
    assert_eq!(serde_json::from_str::<Brought>(text).unwrap(), brought);
    let missed = Missed {
        position: 2,
        reason: "gone",
    };
    let text = r#"{"position":2,"reason":"gone"}"#;
    assert_eq!(serde_json::to_string(&missed).unwrap(), text);
}
