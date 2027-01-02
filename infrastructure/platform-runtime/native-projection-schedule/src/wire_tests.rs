use super::*;
use crate::Failure;
use crate::decide::Member;
use crate::schedule::Stage;

#[test]
fn a_reply_names_each_member_that_ran() {
    let RunReply::Ran(ran) = run_reply("applied native-search-1 5 12 3\n", 1) else {
        panic!("one member");
    };
    assert_eq!((ran.owner.as_str(), ran.token), ("native-search-1", 5));
    let pass = |checkpoint, processed| {
        Some(RanMember {
            checkpoint,
            processed,
        })
    };
    assert_eq!(ran.members, [pass(12, 3)]);
    let RunReply::Ran(ran) = run_reply("applied native-x-1 5 2 12 3 9 0\n", 3) else {
        panic!("three members");
    };
    assert_eq!(ran.members, [pass(12, 3), pass(9, 0), None]);
    assert!(!ran.waits);
    let RunReply::Ran(ran) = run_reply("waiting native-x-1 5 2 12 0 9 4\n", 2) else {
        panic!("two members");
    };
    assert_eq!(ran.members, [pass(12, 0), pass(9, 4)]);
    assert!(ran.waits);
}

#[test]
fn a_reply_that_is_not_whole_is_no_pass() {
    for reply in [
        "",
        "applied native-x-1 5 12 3",
        "applied native-x-1 5 12\n",
        "applied native-x-1 five 12 3\n",
        "applied native-x-1 5 12 3 9 0\n",
        "applied native-x-1 5 12 -3\n",
        "waits native-x-1 5 12 3\n",
        "recovery native-x-1 5 current\n",
    ] {
        let read = run_reply(reply, 1);
        assert!(matches!(read, RunReply::Failed(Cause::Host)), "{reply:?}");
    }
    for reply in [
        "applied native-x-1 5 2 12 3\n",
        "applied native-x-1 5 0\n",
        "applied native-x-1 5 3 1 1 2 1 3 1\n",
    ] {
        let read = run_reply(reply, 2);
        assert!(matches!(read, RunReply::Failed(Cause::Host)), "{reply:?}");
    }
    assert!(matches!(run_reply("contended\n", 1), RunReply::Contended));
    assert!(matches!(
        run_reply("failed\n", 1),
        RunReply::Failed(Cause::Refused)
    ));
    assert!(matches!(
        run_reply("refused\n", 1),
        RunReply::Failed(Cause::NotRun)
    ));
    assert!(matches!(
        run_reply("overrun\n", 1),
        RunReply::Failed(Cause::Overrun)
    ));
    assert!(matches!(
        run_reply("waiting\n", 1),
        RunReply::Failed(Cause::Waiting)
    ));
}

#[test]
fn a_recovery_reply_names_its_step() {
    for (reply, expected) in [
        ("current", Step::Current),
        ("reset", Step::Reset),
        ("replayed 12 3", Step::Replayed),
        ("replayed 2 12 3 9 0", Step::Replayed),
        ("completed 12", Step::Completed),
    ] {
        let read = step_reply(&format!("recovery native-x-1 5 {reply}\n"));
        let StepReply::Stepped { token: 5, step } = read else {
            panic!("{reply}");
        };
        assert_eq!(step, expected);
    }
    for reply in ["recovery native-x-1 5 gone\n", "recovery native-x-1\n", ""] {
        assert!(
            matches!(step_reply(reply), StepReply::Failed(Cause::Host)),
            "{reply:?}"
        );
    }
    assert!(matches!(step_reply("contended\n"), StepReply::Contended));
    assert!(matches!(
        step_reply("overrun\n"),
        StepReply::Failed(Cause::Overrun)
    ));
    assert!(matches!(
        step_reply("waiting\n"),
        StepReply::Failed(Cause::Waiting)
    ));
}

fn group() -> Group {
    Group {
        context: "checkout",
        projection: "cart",
        revision: 4,
        reset: Reset::Other,
        members: vec![Member {
            checkpoint: "orders:v1",
            source: "ordering",
            event_types: &[],
            cascade_budget: 0,
        }],
        awaits: &[],
    }
}

const STATUS: &str = r#"{"projectionName":"cart","targetContextName":"checkout","projectionRevision":4,"subscriptions":[{"checkpointKey":"orders:v1","sourceContextName":"ordering","targetContextName":"checkout","projectionName":"cart"}]}"#;

#[test]
fn the_worker_names_groups_and_then_starts() {
    let line = format!(
        r#"{{"group":"checkout-cart","resetStrategy":"truncate-owned-tables","cascadeBudgets":[50],"status":{STATUS}}}"#
    );
    let Some(Asked::Group {
        name,
        reset,
        cascade_budgets,
        status,
    }) = asked(&line)
    else {
        panic!("a group");
    };
    assert_eq!(name, "checkout-cart");
    let found = scheduled(group(), reset, &cascade_budgets, status.clone()).unwrap();
    assert_eq!(found.group.reset, Reset::Truncate);
    assert_eq!(found.group.members[0].cascade_budget, 50);
    assert!(scheduled(group(), reset, &[], status.clone()).is_none());
    let mut other = group();
    other.revision = 5;
    assert!(scheduled(other, reset, &[50], status).is_none());

    let turns = [
        ("one", Beside::None),
        ("small", Beside::Small),
        ("any", Beside::Any),
    ];
    for (turns, expected) in turns {
        let line = format!(r#"{{"start":{{"pollMs":1000,"turns":"{turns}"}}}}"#);
        let Some(Asked::Start { poll, beside }) = asked(&line) else {
            panic!("{line}");
        };
        assert_eq!((poll, beside), (Duration::from_secs(1), expected));
    }
    for line in [
        "",
        "stop",
        "{}",
        r#"{"start":{}}"#,
        r#"{"start":{"pollMs":0,"turns":"one"}}"#,
        r#"{"start":{"pollMs":1000}}"#,
        r#"{"start":{"pollMs":1000,"turns":"all"}}"#,
        r#"{"group":"x","resetStrategy":"drop","cascadeBudgets":[],"status":{}}"#,
        r#"{"group":"x","resetStrategy":"none","cascadeBudgets":[-1],"status":{}}"#,
    ] {
        assert!(asked(line).is_none(), "{line}");
    }
}

#[test]
fn each_event_is_one_line_that_names_its_group() {
    let names = ["checkout-cart".to_owned(), "search".to_owned()];
    let failure = Failure {
        cause: Cause::Database,
        code: Some("57014".into()),
    };
    for (event, line) in [
        (
            Event::Failed {
                group: 1,
                stage: Stage::After,
                failure,
            },
            json!({"event": "failed", "group": "search", "stage": "after", "cause": "database", "code": "57014"}),
        ),
        (
            Event::Recovery {
                group: 0,
                outcome: Recovery::Failed("why"),
            },
            json!({"event": "recovery", "group": "checkout-cart", "outcome": "failed", "reason": "why"}),
        ),
        (
            Event::Recovering { group: 0 },
            json!({"event": "recovering", "group": "checkout-cart"}),
        ),
        (
            Event::Looked {
                waited: Duration::from_millis(1_500),
            },
            json!({"event": "looked", "waitedMs": 1_500}),
        ),
        (
            Event::Unread {
                contexts: vec!["ordering"],
            },
            json!({"event": "unread", "contexts": ["ordering"]}),
        ),
    ] {
        one_line(&told(&event, &names), &line);
    }
    one_line(
        &ran("checkout-cart", "applied", 7, 2),
        &json!({"event": "ran", "group": "checkout-cart", "outcome": "applied", "runMs": 7, "processed": 2}),
    );
    for over in [false, true] {
        one_line(
            &turn("checkout-cart", over),
            &json!({"event": "turn", "group": "checkout-cart", "over": over}),
        );
    }
    one_line(
        &refused(&[("ordering", Cause::Connect), ("catalog", Cause::Refused)]),
        &json!({"event": "refused", "contexts": ["ordering", "catalog"], "misconfigured": ["catalog"]}),
    );
}

fn one_line(told: &str, line: &Value) {
    assert!(told.ends_with('\n') && told.matches('\n').count() == 1);
    assert_eq!(serde_json::from_str::<Value>(told).unwrap(), *line);
}
