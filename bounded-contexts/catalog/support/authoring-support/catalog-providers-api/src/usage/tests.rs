use super::*;
use catalog_control_plane_readiness::scrydex_usage_cache::{
    CheckedUsage, CompletedUsage, CreditState,
};

/// The account after these checks, each long after the one before.
pub fn after(checks: Vec<CompletedUsage>, retry_after: Option<u64>) -> Usage {
    let mut cache = ScrydexUsageCache::default();
    let mut last = None;
    for (day, check) in checks.into_iter().enumerate() {
        let now = format!("2027-01-{:02}T10:00:00.000Z", day + 1);
        let mode = ReadMode::Ordinary(RefreshPurpose::Readiness);
        let ReadPlan::Start(refresh) = cache.read(&now, mode) else {
            panic!("it was not due");
        };
        last = cache.finish(&refresh, check);
    }
    Usage {
        seen: last.unwrap(),
        retry_after,
    }
}

pub fn checked(credit_state: CreditState) -> CompletedUsage {
    CompletedUsage::Checked(CheckedUsage {
        observed_at: "2027-01-01T10:00:00.000Z".into(),
        credit_state,
        total_credits: Some(1_000),
        remaining_credits: Some(900),
        used_credits: Some(100),
        billing_period: None,
        diagnostic: "so it is".into(),
    })
}

pub fn refused(code: &str) -> CompletedUsage {
    CompletedUsage::Unavailable {
        code: Some(code.into()),
        degraded_diagnostic: Some("why not".into()),
        credit_diagnostic: None,
    }
}

fn told(usage: &Usage) -> Vec<(String, String, String)> {
    let told = usage.diagnostics();
    let text = |of: &Value, name: &str| of[name].as_str().unwrap().to_owned();
    told.iter()
        .map(|one| {
            (
                text(one, "code"),
                text(one, "severity"),
                text(one, "message"),
            )
        })
        .collect()
}

fn line(code: &str, severity: &str, message: &str) -> (String, String, String) {
    (code.into(), severity.into(), message.into())
}

#[test]
fn a_check_that_went_well_tells_of_the_credits() {
    let lags = line("scrydex-account-usage-stale-window", "info", LAGS);
    let checks = |severity| line("scrydex-account-usage-checked", severity, CHECKED);
    for (state, expected) in [
        (CreditState::Available, vec![checks("info"), lags.clone()]),
        (CreditState::Unknown, vec![checks("info"), lags.clone()]),
        (
            CreditState::Low,
            vec![
                checks("info"),
                line("scrydex-credit-low", "warning", "so it is"),
                lags.clone(),
            ],
        ),
        (
            CreditState::Exhausted,
            vec![
                checks("error"),
                line("scrydex-credit-exhausted", "error", "so it is"),
                lags.clone(),
            ],
        ),
    ] {
        let usage = after(vec![checked(state)], None);
        assert_eq!(told(&usage), expected);
        assert_eq!(usage.refusal(), None);
    }
}

#[test]
fn a_check_that_failed_tells_why_and_not_what_was_seen_before() {
    for (code, severity, refusal) in [
        ("credential-invalid", "error", Some(0)),
        ("adapter-authentication-failed", "error", Some(1)),
        ("provider-rate-limited", "warning", None),
    ] {
        let usage = after(vec![checked(CreditState::Low), refused(code)], Some(30));
        assert_eq!(told(&usage), [line(code, severity, "why not")]);
        assert_eq!(usage.diagnostics()[0]["retryAfterSeconds"], 30);
        assert_eq!(usage.refusal(), refusal);
        assert_eq!(usage.seen.credit_state, "low");
    }
    let usage = after(vec![refused("scrydex-credit-exhausted")], None);
    let expected = [
        line("scrydex-credit-exhausted", "error", "why not"),
        line("scrydex-credit-exhausted", "error", NO_CREDITS),
    ];
    assert_eq!(told(&usage), expected);
    assert_eq!(usage.diagnostics()[0]["retryAfterSeconds"], Value::Null);
}
