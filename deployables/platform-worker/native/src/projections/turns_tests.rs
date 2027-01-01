use super::*;
use serde_json::json;

thread_local! {
    static TOOK: RefCell<Vec<u64>> = const { RefCell::new(Vec::new()) };
}

const MEMBERS: [Member; 2] = [
    Member {
        checkpoint: "items:catalog:v1",
        source: "catalog",
        event_types: &["created", "revised"],
        cascade_budget: 0,
    },
    Member {
        checkpoint: "stock:inventory:v1",
        source: "inventory",
        event_types: &["created"],
        cascade_budget: 0,
    },
];

/// Everything happens a second and some milliseconds after the epoch.
fn at(ms: u64) -> Duration {
    Duration::from_millis(1_000 + ms)
}

fn turns() -> Turns<'static> {
    static OF: [Member; 2] = MEMBERS;
    Turns::new(OF.iter().collect(), |took| {
        let ms = u64::try_from(took.as_millis()).unwrap();
        TOOK.with_borrow_mut(|all| all.push(ms));
    })
}

fn commit(first: u64, event_type: &str, ms: u64) -> Commit {
    Commit {
        first,
        event_types: vec![event_type.into()],
        at: 1_000 + ms,
    }
}

fn status(checkpoint: &str, position: u64) -> String {
    let of = json!({ "checkpointKey": checkpoint, "lastGlobalPosition": position.to_string() });
    json!({ "event": "status", "group": "items", "status": { "subscriptions": [of] } }).to_string()
}

fn took() -> Vec<u64> {
    TOOK.take()
}

#[test]
fn an_event_is_measured_to_the_turn_that_went_past_it() {
    let (turns, items) = (turns(), "items:catalog:v1");
    turns.hear(&status(items, 4), at(0));
    turns.told(
        "catalog",
        &[commit(5, "created", 10), commit(6, "revised", 20)],
        at(12),
    );
    turns.hear(&status(items, 4), at(50));
    turns.hear("{\"event\":\"looked\",\"waitedMs\":0}", at(55));
    assert!(took().is_empty());
    // Both with one turn, which counts once.
    turns.hear(&status(items, 6), at(110));
    turns.hear(&status(items, 7), at(120));
    assert_eq!(took(), [100]);
    // The status came before the news of the commit.
    turns.hear(&status(items, 8), at(230));
    turns.told("catalog", &[commit(8, "created", 200)], at(260));
    assert_eq!(took(), [30]);
}

#[test]
fn nobody_waits_for_what_his_group_does_not_handle() {
    let turns = turns();
    turns.told("catalog", &[commit(5, "archived", 0)], at(1));
    turns.told("inventory", &[commit(5, "revised", 0)], at(1));
    turns.hear(&status("items:catalog:v1", 9), at(10));
    turns.hear(&status("stock:inventory:v1", 9), at(10));
    turns.hear(&status("another:catalog:v1", 9), at(10));
    assert!(took().is_empty());
}

#[test]
fn one_that_waits_too_long_is_not_measured_and_makes_room() {
    let (turns, items) = (turns(), "items:catalog:v1");
    turns.told("catalog", &[commit(5, "created", 0)], at(1));
    turns.told("catalog", &[commit(9, "created", 299_000)], at(299_001));
    turns.hear(&status(items, 5), at(300_001));
    assert!(took().is_empty());
    turns.told("catalog", &[commit(12, "created", 300_100)], at(300_101));
    turns.told("catalog", &[commit(20, "created", 600_200)], at(600_201));
    turns.hear(&status(items, 20), at(600_300));
    assert_eq!(took(), [100]);
}

#[test]
fn it_has_the_name_and_the_limit_of_the_typescript_workers() {
    let worker = include_str!("../../../../../infrastructure/observability/index.ts");
    assert!(
        worker.contains(
            "lazyHistogram(\"chase_sets_projection_event_to_turn_ms\", { unit: \"ms\" })"
        )
    );
    let wakes =
        include_str!("../../../../../infrastructure/platform-runtime/projection-schedule-wakes.ts");
    assert!(wakes.contains("const EXPECTED_LIMIT_MS = 300_000;"));
}
