use catalog_source_observation_run_status::{
    ChildStatus, RunStatus,
    failure_diagnostic::{FailureChild, FailureResult, PlannedUnit, terminal_failure_diagnostic},
    import_credits::{
        ASKED_UNKNOWN, COST_UNKNOWN, MONTH_UNKNOWN, NOT_CONFIRMED, is_refusal, over_batch,
        over_month,
    },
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

fn unasked(words: &str) -> FailureChild<'_> {
    FailureChild {
        status: ChildStatus::Failed,
        planned_unit: PlannedUnit::from_plan("scrydex", "scrydex:one-piece:single-card"),
        link_error: Some(words),
        job_error: None,
        result: None,
    }
}

#[test]
fn says_why_an_import_was_refused_if_nothing_else_went_wrong() {
    let (batch, month) = (over_batch(2, 3, 2), over_month(2, 1));
    let ended = |status| FailureChild {
        status,
        planned_unit: PlannedUnit::from_plan("tcgdex", "tcgdex:pokemon:single-card"),
        link_error: None,
        job_error: Some("something else"),
        result: None,
    };
    let told = |children: &[FailureChild<'_>]| {
        terminal_failure_diagnostic(RunStatus::Partial, None, children).unwrap()
    };
    assert_eq!(told(&[unasked(&batch), unasked(&month)]), batch);
    assert_eq!(
        told(&[ended(ChildStatus::Completed), unasked(&month)]),
        month
    );
    // Another failure is told as before, and so is a refusal of a job that was asked for.
    let summary = "Scope Sync Run ended partial: scrydex / scrydex:one-piece:single-card (failed).";
    assert_eq!(
        told(&[unasked(&batch), ended(ChildStatus::Failed)]),
        summary
    );
    let asked = FailureChild {
        job_error: Some("something else"),
        ..unasked(&batch)
    };
    assert_eq!(told(&[asked]), summary);
    assert_eq!(told(&[unasked("Provider failed.")]), summary);
}

#[test]
fn a_refusal_is_known_by_its_whole_text() {
    let (batch, month) = (over_batch(2, 3, 2), over_month(2, 0));
    for words in [
        COST_UNKNOWN,
        ASKED_UNKNOWN,
        MONTH_UNKNOWN,
        NOT_CONFIRMED,
        &batch,
        &month,
    ] {
        assert!(is_refusal(words), "{words}");
        assert!(!is_refusal(&format!("{words} ")), "{words}");
        assert!(!is_refusal(&format!("It said: {words}")), "{words}");
    }
    for words in [
        "",
        "This import takes some Scrydex requests, and 1 are left this month.",
        "This import takes 2 Scrydex requests, and  are left this month.",
        "This import takes 2 Scrydex requests. The batch may make 3 and has used -1.",
        "This import takes 2 Scrydex requests. The batch may make 3.",
    ] {
        assert!(!is_refusal(words), "{words}");
    }
}
