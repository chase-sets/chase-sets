use super::*;
use serde_json::json;

const OBSERVABILITY: &str = include_str!("../../../../../infrastructure/observability/index.ts");
const SCHEDULE: &str =
    include_str!("../../../../../infrastructure/platform-runtime/projection-schedule.ts");

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            OBSERVABILITY,
            "export function recordProjectionStatus(",
            "/** What became of",
            0x2176_feee_e48f_0e1a_u64,
        ),
        (
            OBSERVABILITY,
            "const PROJECTION_PASS_RETRY_GAP_MS",
            "/**\n * Publishes since when",
            0x121b_4ac1_69aa_16fd_u64,
        ),
        (
            OBSERVABILITY,
            "export function trackScheduleWait(",
            "/**\n * Publishes how long the longest",
            0x4065_3155_2a1c_0827_u64,
        ),
        (
            SCHEDULE,
            "function observe(",
            "/** Throws on whatever",
            0xb1de_324f_dc80_ede6_u64,
        ),
        // What confirms a group on the status page (`Heard::is_confirmed`).
        (
            SCHEDULE,
            "case \"recovering\":",
            "input.onRan",
            0x8424_575b_62d7_6fe8_u64,
        ),
    ];
    for (source, from, to, expected) in pins {
        let source = source.replace('\r', "");
        let (_, rest) = source.split_once(from).expect(from);
        let length = rest.find(to).expect(to);
        let text = format!("{from}{}", &rest[..length]);
        // FNV-1a.
        let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        assert_eq!(hash, expected, "{from} is now {hash:#018x}");
    }
    for (_, name) in GAUGES {
        assert!(OBSERVABILITY.contains(&format!("\"{name}\"")), "{name}");
    }
}

/// Where a subscription is, where its source ends, and whether a checkpoint was read.
type At = (u64, u64, bool);

const fn at(position: u64, head: u64) -> At {
    (position, head, true)
}

const fn unknown(head: u64) -> At {
    (0, head, false)
}

fn seconds(seconds: u64) -> Duration {
    Duration::from_secs(seconds)
}

/// The line that tells these positions of a group; `blocked` is the subscription with a blocked stream.
fn status(group: &str, positions: &[At], blocked: Option<usize>) -> String {
    let subscriptions = positions.iter().enumerate();
    let subscriptions = subscriptions.map(|(i, (position, head, is_known))| {
        json!({
            "initialized": is_known,
            "lastGlobalPosition": position.to_string(),
            "sourceHeadGlobalPosition": head.to_string(),
            "blockedStreamCount": u8::from(blocked == Some(i)),
        })
    });
    let status = json!({
        "blockedStreamCount": u8::from(blocked.is_some()),
        "poisonEventCount": 2,
        "subscriptions": subscriptions.collect::<Vec<_>>(),
    });
    json!({ "event": "status", "group": group, "status": status }).to_string()
}

fn ended(group: &str, how: &str) -> String {
    json!({ "event": how, "group": group, "stage": "run", "cause": "deadline" }).to_string()
}

/// What is known of this group alone.
fn passes(group: &str) -> Passes {
    let passes = Passes::new("staging");
    passes.groups().passes.retain(|name, _| *name == group);
    passes
}

/// The value of a worker's only group, if it has one.
fn value(passes: &Passes, of: Gauge, now: Duration) -> Option<f64> {
    passes.values(of, now).first().map(|(value, _)| *value)
}

#[test]
fn a_failed_pass_is_progress_only_when_the_subscription_that_holds_the_group_moved() {
    let looks: [(&str, [At; 2], bool); 9] = [
        ("first look", [at(5, 9), at(2, 9)], false),
        (
            "the first subscription advances",
            [at(6, 9), at(2, 9)],
            true,
        ),
        (
            "and catches up, so the second now holds the group",
            [at(9, 12), at(2, 12)],
            false,
        ),
        (
            "the first follows its source while the second is stuck",
            [at(12, 15), at(2, 15)],
            false,
        ),
        ("the second advances", [at(15, 18), at(3, 18)], true),
        ("nothing moves", [at(15, 18), at(3, 18)], false),
        ("a reset", [unknown(18), unknown(18)], false),
        (
            "the first checkpoint after it",
            [at(1, 18), unknown(18)],
            false,
        ),
        ("the replay", [at(4, 18), unknown(18)], true),
    ];
    let passes = passes("seller-accounts");
    for (now, (name, positions, is_progress)) in (1..).map(seconds).zip(looks) {
        passes.hear(&status("seller-accounts", &positions, None), now);
        passes.hear(&ended("seller-accounts", "failed"), now);
        let progressed = value(&passes, Gauge::Progressed, now);
        assert_eq!(progressed == Some(now.as_secs_f64()), is_progress, "{name}");
        assert_eq!(value(&passes, Gauge::Unfinished, now), Some(1.0), "{name}");
    }
}

#[test]
fn a_pass_over_independent_sources_is_progress_only_when_none_of_them_is_stuck() {
    type Look = (&'static str, &'static str, [At; 2], Option<usize>, bool);
    let looks: [Look; 12] = [
        (
            "first look, one behind",
            "completed",
            [at(5, 9), at(9, 9)],
            None,
            false,
        ),
        ("it advances", "completed", [at(6, 9), at(9, 9)], None, true),
        (
            "it waits while the other follows its source",
            "completed",
            [at(6, 12), at(12, 12)],
            None,
            false,
        ),
        (
            "and fails for it once the other has nothing left",
            "failed",
            [at(6, 12), at(12, 12)],
            None,
            false,
        ),
        (
            "what it waited for is there",
            "completed",
            [at(12, 12), at(12, 12)],
            None,
            true,
        ),
        (
            "an event is stored after the pass",
            "completed",
            [at(12, 13), at(12, 12)],
            None,
            true,
        ),
        (
            "a stream is blocked",
            "completed",
            [at(13, 13), at(14, 14)],
            Some(1),
            false,
        ),
        (
            "the others move past it",
            "failed",
            [at(14, 14), at(15, 15)],
            Some(1),
            false,
        ),
        (
            "it is repaired",
            "completed",
            [at(14, 14), at(15, 15)],
            None,
            true,
        ),
        (
            "one fails, and all were where their sources had been",
            "failed",
            [at(14, 16), at(16, 16)],
            None,
            true,
        ),
        (
            "a reset",
            "completed",
            [unknown(16), at(16, 16)],
            None,
            false,
        ),
        (
            "a source without an event",
            "completed",
            [at(16, 16), unknown(0)],
            None,
            true,
        ),
    ];
    let passes = passes("desired-state");
    for (now, (name, how, positions, blocked, is_progress)) in (1..).map(seconds).zip(looks) {
        passes.hear(&status("desired-state", &positions, blocked), now);
        passes.hear(&ended("desired-state", how), now);
        let progressed = value(&passes, Gauge::Progressed, now);
        assert_eq!(progressed == Some(now.as_secs_f64()), is_progress, "{name}");
        let unfinished = if is_progress && how == "completed" {
            0.0
        } else {
            1.0
        };
        assert_eq!(
            value(&passes, Gauge::Unfinished, now),
            Some(unfinished),
            "{name}"
        );
    }
}

#[test]
fn a_group_counts_as_tried_until_it_completes_or_is_left_alone() {
    let passes = passes("category");
    let unfinished = |now| value(&passes, Gauge::Unfinished, seconds(now));
    assert_eq!(unfinished(1_000), Some(0.0));
    passes.hear(&ended("category", "failed"), seconds(1_000));
    assert_eq!(unfinished(1_240), Some(1.0));
    assert_eq!(unfinished(1_241), Some(0.0));
    passes.hear(&ended("category", "failed"), seconds(1_241));
    passes.hear(&ended("category", "completed"), seconds(1_241));
    assert_eq!(unfinished(1_241), Some(0.0));
    assert_eq!(
        value(&passes, Gauge::Progressed, seconds(2_000)),
        Some(1_241.0)
    );

    // Neither another group's, nor one that only could not record that it is ready.
    passes.hear(&ended("search", "failed"), seconds(1_242));
    let unready = json!({ "event": "failed", "group": "category", "stage": "readiness", "cause": "deadline" });
    passes.hear(&unready.to_string(), seconds(1_242));
    assert_eq!(unfinished(1_242), Some(0.0));
    for (outcome, is_tried) in [("contended", 0.0), ("blocked", 0.0), ("failed", 1.0)] {
        let recovery = json!({ "event": "recovery", "group": "category", "outcome": outcome });
        passes.hear(&recovery.to_string(), seconds(1_243));
        assert_eq!(unfinished(1_243), Some(is_tried), "{outcome}");
    }
}

#[test]
fn what_is_told_of_a_group_holds_while_its_contexts_are_read() {
    let passes = passes("category");
    let observed = |now| value(&passes, Gauge::Observed, seconds(now));
    assert_eq!(observed(100), None);
    passes.hear(&status("category", &[at(3, 9)], Some(0)), seconds(100));
    assert_eq!(value(&passes, Gauge::Blocked, seconds(100)), Some(1.0));
    assert_eq!(value(&passes, Gauge::Poison, seconds(100)), Some(2.0));
    assert_eq!((observed(150), observed(900)), (Some(150.0), Some(400.0)));

    passes.hear(r#"{"event":"looked"}"#, seconds(200));
    assert_eq!(observed(900), Some(500.0));
    passes.hear(r#"{"event":"unread","contexts":["catalog"]}"#, seconds(210));
    passes.hear(r#"{"event":"looked"}"#, seconds(230));
    assert_eq!(observed(900), Some(500.0));
    passes.hear(r#"{"event":"unread","contexts":[]}"#, seconds(240));
    passes.hear(r#"{"event":"looked"}"#, seconds(260));
    assert_eq!(observed(900), Some(560.0));
}

#[test]
fn a_wait_goes_on_rising_while_the_schedule_tells_nothing() {
    let passes = passes("category");
    passes.hear(r#"{"event":"looked","waitedMs":0}"#, seconds(1_000));
    assert_eq!(passes.waited(seconds(1_030)), 30.0);
    passes.hear(r#"{"event":"looked","waitedMs":90000}"#, seconds(1_030));
    assert_eq!(passes.waited(seconds(1_030)), 90.0);
    assert_eq!(passes.waited(seconds(1_700)), 760.0);
}

/// The TypeScript worker cuts a label to 80 characters and replaces any but these.
#[test]
fn every_group_has_the_labels_of_the_typescript_worker() {
    let passes = Passes::new("staging");
    let groups = passes.groups();
    assert_eq!(groups.passes.len(), known::groups().count());
    for pass in groups.passes.values() {
        let names = pass.labels.iter().map(|label| label.key.as_str());
        assert_eq!(
            names.collect::<Vec<_>>(),
            ["environment", "target_context", "projection"]
        );
        for label in &pass.labels {
            let value = label.value.as_str();
            let is_plain = |letter: char| letter.is_ascii_alphanumeric() || "_.-".contains(letter);
            assert!(
                !value.is_empty() && value.len() <= 80 && value.chars().all(is_plain),
                "{value}"
            );
        }
    }
}
