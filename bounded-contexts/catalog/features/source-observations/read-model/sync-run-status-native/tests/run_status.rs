use std::collections::BTreeMap;

use catalog_source_observation_run_status::{
    ChildStatus, DurableStatus, IntegrationJob, LinkState, Phase, RunStatus, child_status,
    run_status,
};
use serde::Deserialize;

#[derive(Deserialize)]
struct Fixture {
    children: BTreeMap<String, ChildCase>,
    runs: Vec<RunCase>,
}

#[derive(Deserialize)]
struct ChildCase {
    link: String,
    job: Option<JobCase>,
    expected: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JobCase {
    status: String,
    phase: String,
    #[serde(default)]
    extension_scope: bool,
    claimed_until: Option<String>,
    #[serde(default)]
    failed_outcomes: u64,
    error_message: Option<String>,
}

#[derive(Deserialize)]
struct RunCase {
    children: Vec<String>,
    selected: usize,
    fanout: String,
    expected: String,
}

fn durable_status(status: &str) -> DurableStatus {
    match status {
        "queued" => DurableStatus::Queued,
        "running" => DurableStatus::Running,
        "failed" => DurableStatus::Failed,
        "completed" => DurableStatus::Completed,
        _ => panic!("unknown durable status in fixture"),
    }
}

fn decode_child(case: &ChildCase) -> ChildStatus {
    let link = match case.link.as_str() {
        "attached-to-child-payload" => LinkState::Attached,
        "reused-active-child-job" => LinkState::ReusedActive,
        "reused-settled-child-job" => LinkState::ReusedSettled,
        "child-enqueue-failed" => LinkState::EnqueueFailed,
        _ => panic!("unknown link state in fixture"),
    };
    child_status(
        link,
        case.job.as_ref().map(|job| IntegrationJob {
            status: durable_status(&job.status),
            phase: match job.phase.as_str() {
                "queued" => Phase::Queued,
                "processing" => Phase::Processing,
                "waiting-for-extension" => Phase::WaitingForExtension,
                "completed" => Phase::Completed,
                "failed" => Phase::Failed,
                _ => panic!("unknown phase in fixture"),
            },
            extension_scope: job.extension_scope,
            // This reducer consumes whether the lease is expired; the exact
            // storage timestamp parser is outside its contract. Fixture clock
            // is 2026-12-01T00:00:00.000Z on both sides.
            lease_expired: match job.claimed_until.as_deref() {
                None | Some("not-a-date" | "2026-12-01T00:00:00.000Z") => true,
                Some("2026-12-01T00:00:00.001Z") => false,
                Some(_) => panic!("fixture timestamp lacks a test disposition"),
            },
            failed_outcomes: job.failed_outcomes,
            error_message: job.error_message.as_deref(),
        }),
    )
}

#[test]
fn shared_catalog_linked_job_and_run_observations() {
    let fixture: Fixture = serde_json::from_str(include_str!("fixtures/run-status.json")).unwrap();
    let mut statuses = BTreeMap::new();
    for (name, case) in &fixture.children {
        let status = decode_child(case);
        let observed = match status {
            ChildStatus::ReusedActive => "reused-active-job".into(),
            other => format!("{other:?}").to_ascii_lowercase(),
        };
        assert_eq!(observed, case.expected, "{name}");
        statuses.insert(name, status);
    }
    for case in fixture.runs {
        let children: Vec<_> = case.children.iter().map(|name| statuses[name]).collect();
        let observed = run_status(&children, case.selected, durable_status(&case.fanout));
        assert_eq!(
            format!("{observed:?}").to_ascii_lowercase(),
            case.expected,
            "{:?}",
            case.children,
        );
    }
}

#[test]
fn an_observed_retried_child_is_still_active() {
    assert_eq!(
        run_status(&[ChildStatus::Retried], 1, DurableStatus::Completed),
        RunStatus::Running,
    );
}
