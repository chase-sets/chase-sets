use catalog_source_observation_run_status::{
    ChildStatus, RunStatus,
    failure_diagnostic::{FailureChild, FailureResult, PlannedUnit, terminal_failure_diagnostic},
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    diagnostic: String,
    provider_key: Option<String>,
    run_error: Option<String>,
    link_error: Option<String>,
    job_error: Option<String>,
    transport_reason: Option<String>,
    expected: String,
}

#[test]
fn matches_incumbent_worker_terminal_diagnostics() {
    let cases: Vec<Case> =
        serde_json::from_str(include_str!("fixtures/failure-diagnostic.json")).unwrap();
    assert_eq!(cases.len(), 10);
    for case in cases {
        let provider = case.provider_key.as_deref().unwrap_or("mtgjson");
        let unit = if provider == "scrydex" {
            "scrydex:lorcana:single-card:source-observation-import"
        } else {
            "mtgjson:mtg:single-card:reference-data"
        };
        let reasons = [case
            .transport_reason
            .as_deref()
            .unwrap_or("SyntaxError: SYNTHDATA is not valid JSON")];
        let child = FailureChild {
            status: ChildStatus::Partial,
            planned_unit: PlannedUnit::from_plan(provider, unit),
            link_error: case.link_error.as_deref(),
            job_error: case.job_error.as_deref(),
            result: Some(FailureResult {
                failed: 1,
                failed_reasons: &reasons,
            }),
        };
        let actual =
            terminal_failure_diagnostic(RunStatus::Partial, case.run_error.as_deref(), &[child]);
        assert_eq!(
            actual.as_deref(),
            Some(case.expected.as_str()),
            "{}",
            case.diagnostic
        );
        assert!(
            !actual.unwrap().contains("SYNTHDATA"),
            "{}",
            case.diagnostic
        );
    }
}

#[test]
fn prefers_a_later_eligible_diagnostic_to_the_first_generic_summary() {
    let children = [
        FailureChild {
            status: ChildStatus::Partial,
            planned_unit: PlannedUnit::from_plan("mtgjson", "mtgjson:mtg:single-card"),
            link_error: Some("SYNTHDATA"),
            job_error: None,
            result: None,
        },
        FailureChild {
            status: ChildStatus::Running,
            planned_unit: None,
            link_error: Some("Scryfall request failed with HTTP 501."),
            job_error: None,
            result: None,
        },
        FailureChild {
            status: ChildStatus::Failed,
            planned_unit: None,
            link_error: None,
            job_error: Some("Scryfall request failed with HTTP 504."),
            result: None,
        },
    ];
    assert_eq!(
        terminal_failure_diagnostic(RunStatus::Failed, None, &children).as_deref(),
        Some("Scryfall request failed with HTTP 504."),
    );
    assert_eq!(
        terminal_failure_diagnostic(RunStatus::Failed, None, &children[..2]).as_deref(),
        Some("Scope Sync Run ended failed: mtgjson / mtgjson:mtg:single-card (partial)."),
    );
    assert_eq!(
        terminal_failure_diagnostic(RunStatus::Running, None, &children),
        None
    );
}

#[test]
fn refuses_unstructured_labels_in_a_fallback() {
    let child = FailureChild {
        status: ChildStatus::Cancelled,
        planned_unit: PlannedUnit::from_plan("scrydex", "https://provider.invalid/SYNTHDATA"),
        link_error: None,
        job_error: Some("provider-request-failed: SYNTHDATA"),
        result: None,
    };
    assert_eq!(
        terminal_failure_diagnostic(RunStatus::Cancelled, None, &[child]).as_deref(),
        Some("Scope Sync Run ended cancelled."),
    );
}
