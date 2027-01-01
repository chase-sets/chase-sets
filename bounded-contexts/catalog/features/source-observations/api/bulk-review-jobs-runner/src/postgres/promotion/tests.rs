use super::*;
use crate::postgres::BulkReviews;
use chase_sets_projection_runner::postgres::lane::Lane;

const HIERARCHY: &str =
    include_str!("../../../../source-observation-promotion-reference-hierarchy.ts");

#[test]
fn waits_for_other_sets_as_long_as_the_incumbent() {
    assert!(HIERARCHY.contains("const SET_CREATION_WAIT_MS = 30_000;"));
    assert_eq!(WAIT, Duration::from_millis(30_000));
}

#[test]
fn has_room_for_a_picture_within_the_time_of_a_pass() {
    let schedule = <BulkReviews as Lane>::SCHEDULE;
    // A host ends a pass after 75 seconds. Another unit may have been first, for five.
    let around = Duration::from_secs(5 + 15);
    assert!(schedule.pass_timeout <= Duration::from_secs(70));
    assert!(pictures::LIMIT + around <= schedule.pass_timeout);
}

#[test]
fn has_no_room_for_a_picture_after_a_long_wait() {
    let schedule = <BulkReviews as Lane>::SCHEDULE;
    assert!(ROOM + Duration::from_secs(5 + 10) <= schedule.pass_timeout);
    assert!(!has_room_for(pictures::LIMIT, WAIT) && !has_room_for(WAIT, WAIT));
    let short = Duration::from_secs(10);
    assert!(has_room_for(pictures::LIMIT, short) && has_room_for(WAIT, short));
}

#[test]
fn goes_on_with_what_is_left_of_a_step() {
    assert_eq!(
        [limit_after(true), limit_after(false)],
        [Duration::MAX, LIMIT]
    );
}

/// What `Revision::is_last_of` compares has to come from the row, or every promotion is refused.
#[test]
fn reads_a_revision_whole_from_its_row() {
    let (read, _) = OBSERVATION
        .split_once("FROM catalog_source_observations")
        .unwrap();
    let (_, markers) = read.split_once("'),").unwrap();
    let markers: Vec<_> = markers.split(',').map(str::trim).collect();
    assert_eq!(
        markers[..4],
        [
            "source_profile_key",
            "source_profile_version",
            "source_mapping_fingerprint",
            "source_record_hash",
        ]
    );
    assert!(markers[4].starts_with("CASE WHEN normalized"));
}
