use super::*;
use crate::{postgres::BulkReviews, promotion::Correction};
use chase_sets_projection_runner::postgres::lane::Lane;

const HIERARCHY: &str =
    include_str!("../../../../source-observation-promotion-reference-hierarchy.ts");

#[test]
fn waits_for_other_sets_as_long_as_the_incumbent() {
    assert!(HIERARCHY.contains("const SET_CREATION_WAIT_MS = 30_000;"));
    assert_eq!(WAIT, Duration::from_millis(30_000));
}

/// The incumbent's loops have these names (`createDurableJobLoop`), and with them their leases.
#[test]
fn each_lane_has_the_name_of_the_incumbent_s_of_its_number() {
    let names = [
        <BulkReviews as Lane>::SCHEDULE.name,
        <BulkReviews<2> as Lane>::SCHEDULE.name,
    ];
    let of = |lane| format!("job:catalog.source-observation-bulk-jobs.lane-{lane}");
    assert_eq!(names, [of(1), of(2)]);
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

/// An append has one metadata for a stream, and the events keep their order over all streams.
#[test]
fn puts_events_of_several_metadata_into_appends_that_follow_one_another() {
    let observation = || By::Observation("obs_1".to_owned());
    let candidate = || By::Candidate(Correction::of("cand_1"));
    let event = |kind, by: Option<By>| Written {
        by,
        ..Written::new(kind, json!({}))
    };
    let write = |stream: &str, expected, events| Write {
        stream: stream.to_owned(),
        expected,
        events,
    };
    let writes = [
        write("a", 0, vec![event("one", None)]),
        write(
            "b",
            4,
            vec![
                event("two", Some(observation())),
                event("three", Some(observation())),
                event("four", Some(candidate())),
                event("five", None),
            ],
        ),
        write("c", 2, vec![event("six", None)]),
    ];
    let parts = parts(&writes).unwrap();
    let told = |part: &Part<'_>| {
        let kinds: Vec<_> = part.events.iter().map(|event| event.kind).collect();
        format!(
            "{} {} {} {}",
            part.stream,
            part.loaded,
            kinds.join("+"),
            part.metadata
        )
    };
    let appends = parts.iter().map(|parts| parts.iter().map(told).collect());
    let appends: Vec<Vec<String>> = appends.collect();
    assert_eq!(
        appends,
        [
            vec![
                "a 0 one {}",
                "b 4 two+three {\"promotedFromObservationId\":\"obs_1\"}"
            ],
            vec!["b 6 four {\"correctedByCandidateId\":\"cand_1\"}"],
            vec!["b 7 five {}", "c 2 six {}"],
        ]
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
