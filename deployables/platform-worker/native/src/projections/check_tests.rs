//! Which jobs and projections the TypeScript worker runs is in `worker_cases.json`.
use super::*;
use crate::{
    jobs::{PHOTOGRAPHING, PROMOTING},
    reach::tests::Fake,
    worker::tests::{changed, everything, file, with},
};
use serde_json::Value;
use std::collections::BTreeMap;

fn names(value: &Value) -> BTreeSet<String> {
    let names = value.as_array().expect("names").iter();
    names
        .map(|name| name.as_str().expect("a name").to_owned())
        .collect()
}

fn of_worker<T>(env: &BTreeMap<String, String>, ask: impl Fn(&Worker<'_>) -> T) -> T {
    let get = |name: &str| env.get(name).cloned();
    let settings = Settings::read(&get).expect("settings the worker takes");
    ask(&Worker {
        settings: &settings,
        env: &get,
        owner: "check",
        sockets: "/run",
        has_file: &|_| true,
    })
}

fn told(held: Vec<Refused>) -> BTreeSet<(String, &'static str)> {
    held.into_iter().map(|of| (of.part, of.reason)).collect()
}

/// What is named whatever the settings say, until it has a native runner.
const ALWAYS: [(&str, &str); 5] = [
    (
        "job:catalog.source-observation-integration-jobs.lane-1",
        "typescript-only",
    ),
    ("ordering.interrupted-order-release", "typescript-only"),
    ("projection-generation-retention", "typescript-only"),
    ("projection-ledger-compaction", "typescript-only"),
    ("waiting-refunds", "typescript-only"),
];

fn expected(parts: &[(&str, &'static str)]) -> BTreeSet<(String, &'static str)> {
    let parts = parts.iter().chain(&ALWAYS);
    parts
        .map(|(part, why)| ((*part).to_owned(), *why))
        .collect()
}

#[test]
fn it_knows_every_job_the_typescript_worker_runs() {
    let file = file();
    let all = everything();
    let base = names(&file["everything"]["runs"]);
    let differ = |name: &str, found: BTreeSet<String>, expected: BTreeSet<String>| {
        let differ: Vec<_> = found.symmetric_difference(&expected).collect();
        (!differ.is_empty()).then(|| format!("{name}: only one runs {differ:?}"))
    };
    let mut wrong = Vec::from_iter(differ(
        "everything",
        of_worker(&all, composed),
        base.clone(),
    ));
    for case in file["cases"].as_array().unwrap() {
        let env = changed(&all, case["env"].as_object().unwrap());
        let expected = &(&base - &names(&case["ends"])) | &names(&case["begins"]);
        let name = case["name"].as_str().unwrap();
        wrong.extend(differ(name, of_worker(&env, composed), expected));
    }
    assert!(wrong.is_empty(), "{}", wrong.join("\n"));
}

/// Otherwise a projection without a native group would not be named.
#[test]
fn every_projection_of_the_worker_has_a_native_group() {
    let native: BTreeSet<String> = projections().collect();
    let expected = names(&file()["projections"]);
    let differ: Vec<_> = native.symmetric_difference(&expected).collect();
    assert!(differ.is_empty(), "{differ:?}");
}

#[test]
fn what_is_not_listed_is_named() {
    let without = |variable: &str, name: &str| {
        let listed = everything()[variable].clone();
        let others = listed.split(',').filter(|listed| *listed != name);
        others.collect::<Vec<_>>().join(",")
    };
    let groups = without("WORKER_NATIVE_PROJECTION_GROUPS", "policy-pricing");
    let jobs = without("WORKER_NATIVE_JOBS", PHOTOGRAPHING);
    assert_eq!(told(of_worker(&everything(), held)), expected(&[]));
    let env = with(&[
        ("WORKER_NATIVE_PROJECTION_GROUPS", Some(&groups)),
        ("WORKER_NATIVE_JOBS", Some(&jobs)),
    ]);
    let found = expected(&[
        ("policy-pricing", "not-listed"),
        (PHOTOGRAPHING, "not-listed"),
    ]);
    assert_eq!(told(of_worker(&env, held)), found);
}

#[test]
fn a_setting_that_only_node_heeds_is_named() {
    let env = with(&[
        ("SOURCE_OBSERVATION_BULK_JOB_LANE_COUNT", Some("3")),
        (
            "WORKER_WAKE_DISABLED_PROJECTIONS",
            Some("auth:auth-identity-account-projection"),
        ),
        ("CHANNEL_LISTING_RECHECK_ENABLED", Some("true")),
    ]);
    let second = PROMOTING.replace("lane-1", "lane-2");
    let found = expected(&[
        (&second, "further-lane"),
        ("auth:auth-identity-account-projection", "ignored-wakes"),
        ("channels.listing-recheck", "typescript-only"),
    ]);
    assert_eq!(told(of_worker(&env, held)), found);
}

/// The value may be a key that was put into the wrong variable.
#[tokio::test]
async fn no_variable_is_told_with_its_value() {
    let secret = "sk:a-secret";
    let told = async |variable: &str| {
        let env = with(&[(variable, Some(secret))]);
        let lines = check(&|name| env.get(name).cloned()).await;
        assert!(!lines.iter().any(|line| line.contains(secret)), "{lines:?}");
        lines
    };
    for variable in [
        "EBAY_LISTING_COMPARISON_ENABLED",
        "CUSTOMER_FEEDBACK_ATTENTION_TEAM_RECIPIENT_USER_IDS",
    ] {
        let lines = told(variable).await;
        assert_eq!(lines.len(), 1);
        assert!(lines[0].starts_with(&format!("settings: {variable} ")));
    }
    for variable in ["WORKER_NATIVE_PROJECTION_GROUPS", "WORKER_NATIVE_JOBS"] {
        assert!(
            told(variable)
                .await
                .contains(&format!("{variable}: unknown"))
        );
    }
    told("WORKER_WAKE_DISABLED_PROJECTIONS").await;
    let env = with(&[("WORKER_WAKE_DISABLED_PROJECTIONS", Some("a-secret"))]);
    let lines = check(&|name| env.get(name).cloned()).await;
    assert!(lines[0].starts_with("settings: WORKER_WAKE_DISABLED_PROJECTIONS "));
    assert!(!lines[0].contains("a-secret"));
}

/// Without its pictures' program the host is refused, and then no database is asked.
#[tokio::test]
async fn a_host_that_cannot_start_asks_no_database() {
    let env = everything();
    let lines = check(&|name| env.get(name).cloned()).await;
    assert!(lines.contains(&"databases: not-asked".to_owned()));
    assert!(lines.contains(&format!("{PROMOTING}: catalog-pictures")));
}

#[tokio::test]
async fn a_database_that_does_not_answer_is_named() {
    let databases = [("auth", true), ("orders", false), ("pricing", true)];
    let databases = databases.map(|(name, answers)| (name, Fake::answering(answers)));
    let found = told(unreached("database", databases.into_iter()).await);
    assert_eq!(found, [("database orders".to_owned(), "connect")].into());
}
