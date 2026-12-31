use super::*;
use crate::postgres::BulkReviews;
use chase_sets_projection_runner::postgres::lane::Lane;

const PAGES: &str =
    include_str!("../../../../../../../../../contracts/event-core/complete-stream.ts");
const INDEXED: &str = include_str!("../../../../promotion/promotion-target-indexes.ts");
const CANONICAL: &str =
    include_str!("../../../../promotion/promotion-reference-canonicalization.ts");
const HIERARCHY: &str =
    include_str!("../../../../source-observation-promotion-reference-hierarchy.ts");

#[test]
fn says_which_event_a_stream_lacks() {
    let words = |at, version| gap("s", 5, at, version).map(|refusal| refusal.words);
    assert_eq!([words(0, 5), words(2, 7)], [None, None]);
    let told = |words: &str| {
        let words = PAGES.lines().find(|line| line.contains(words)).unwrap();
        words.trim().trim_matches([',', '`']).to_owned()
    };
    let first = told("inclusive read expected")
        .replace("${streamId}", "s")
        .replace("${firstVersion}", "6")
        .replace("${expectedFirstVersion}", "5");
    assert_eq!(words(0, 6), Some(first));
    let later = told("non-contiguous stream versions")
        .replace("${streamId}", "s")
        .replace("${previousVersion}", "6")
        .replace("${currentVersion}", "9")
        .replace("${expectedVersion}", "7");
    assert_eq!(words(2, 9), Some(later));
}

#[test]
fn searches_by_the_indexes_the_schema_has() {
    let value = |source: &'static str, name: &str| {
        let (_, value) = source
            .split_once(&format!("export const {name} ="))
            .unwrap();
        value.split(';').next().unwrap().trim().trim_matches('"')
    };
    let version = value(CANONICAL, "promotionReferenceCasingVersion");
    let unicode = value(CANONICAL, "promotionReferenceUnicodeVersion");
    // The data itself is pinned with the other texts.
    let marker =
        format!("catalog-promotion-reference v{version}; unicode {unicode}; casing-data sha256 ");
    assert!(MARKER.starts_with(&marker));
    for (name, _, _) in FUNCTIONS {
        let name = name.replace(
            &format!("_v{version}"),
            "_v${promotionReferenceCasingVersion}",
        );
        assert!(CANONICAL.contains(&format!("`{name}`")), "{name}");
    }
    let names = INDEXED
        .lines()
        .filter_map(|line| line.trim().strip_prefix("name: `"));
    let names = names.map(|name| {
        name.trim_end_matches("`,")
            .replace("${version}", &format!("v{version}"))
    });
    assert!(names.eq(INDEXES.map(|(name, _)| name.to_owned())));
    for predicate in [OF_ITEMS, OF_PRODUCTS, OF_SOURCES] {
        let (streams, events) = predicate.split_once(" IN (").unwrap();
        assert!(INDEXED.contains(&format!("`{streams} IN (")), "{streams}");
        for event in events.trim_end_matches(')').split(", ") {
            assert!(
                INDEXED.contains(&format!("\"{}\"", event.trim_matches('\''))),
                "{event}"
            );
        }
    }
}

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
