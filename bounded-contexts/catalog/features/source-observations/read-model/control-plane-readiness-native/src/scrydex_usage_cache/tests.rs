use super::*;

const START: &str = "2026-10-09T12:00:00.000Z";
const BEFORE: &str = "2026-10-09T12:14:59.999Z";
const EXPIRY: &str = "2026-10-09T12:15:00.000Z";
const NEXT_EXPIRY: &str = "2026-10-09T12:30:00.000Z";
const ORDINARY: ReadMode = ReadMode::Ordinary(RefreshPurpose::Readiness);

fn start(cache: &mut ScrydexUsageCache, now: &str) -> Refresh {
    let ReadPlan::Start(operation) = cache.read(now, ORDINARY) else {
        panic!("expected one new refresh");
    };
    operation
}

fn checked(observed_at: &str) -> CompletedUsage {
    CompletedUsage::Checked(CheckedUsage {
        observed_at: observed_at.into(),
        credit_state: CreditState::Low,
        total_credits: Some(500),
        remaining_credits: Some(20),
        used_credits: Some(480),
        billing_period: None,
        diagnostic: "checked fixture".into(),
    })
}

fn failure(credit_exhausted: bool) -> CompletedUsage {
    CompletedUsage::Unavailable {
        code: Some(
            if credit_exhausted {
                "scrydex-credit-exhausted"
            } else {
                "fixture-failure"
            }
            .into(),
        ),
        degraded_diagnostic: Some("latest failure".into()),
        credit_diagnostic: Some("fallback".into()),
    }
}

#[test]
fn one_owner_refresh_is_shared_but_diagnostics_never_start_or_join() {
    let mut cache = ScrydexUsageCache::default();
    assert!(matches!(
        cache.read(START, ReadMode::Diagnostic),
        ReadPlan::DiagnosticUnavailable
    ));
    let started = start(&mut cache, START);
    let ReadPlan::Join(joined) = cache.read(START, ReadMode::Ordinary(RefreshPurpose::Bootstrap))
    else {
        panic!("ordinary reader did not join");
    };
    assert!(joined.matches(started.key()));
    assert_eq!(started.purpose(), RefreshPurpose::Readiness);
    assert!(matches!(
        cache.read(START, ReadMode::Diagnostic),
        ReadPlan::DiagnosticUnavailable
    ));
    assert!(cache.finish(&started, checked(START)).is_some());
    assert!(matches!(
        cache.read(BEFORE, ReadMode::Diagnostic),
        ReadPlan::Cached(_)
    ));
    assert!(matches!(
        cache.read(EXPIRY, ReadMode::Diagnostic),
        ReadPlan::DiagnosticUnavailable
    ));
}

#[test]
fn failure_is_retained_for_one_window_without_overwriting_last_checked_balances() {
    let mut cache = ScrydexUsageCache::default();
    let initial = start(&mut cache, START);
    cache.finish(&initial, checked(START)).unwrap();
    let failed = start(&mut cache, EXPIRY);
    let receipt = cache.finish(&failed, failure(false)).unwrap();
    assert_eq!(receipt.observed_at.as_deref(), Some(START));
    assert_eq!(receipt.attempted_at.as_deref(), Some(EXPIRY));
    assert_eq!(receipt.credit_state, "low");
    assert_eq!(receipt.remaining_credits, Some(20.0));
    assert_eq!(receipt.attempt_state, "unavailable");
    assert_eq!(receipt.diagnostic.as_deref(), Some("latest failure"));
    assert!(matches!(cache.read(EXPIRY, ORDINARY), ReadPlan::Cached(_)));
    let later = start(&mut cache, NEXT_EXPIRY);
    let exhausted = cache.finish(&later, failure(true)).unwrap();
    assert_eq!(exhausted.credit_state, "exhausted");
    assert_eq!(exhausted.remaining_credits, Some(20.0));
    assert_eq!(exhausted.observed_at.as_deref(), Some(START));
}

#[test]
fn cancelled_or_foreign_refresh_cannot_publish_or_replace_success() {
    let mut cache = ScrydexUsageCache::default();
    let initial = start(&mut cache, START);
    cache.finish(&initial, checked(START)).unwrap();
    let local = start(&mut cache, EXPIRY);
    let mut foreign_cache = ScrydexUsageCache::default();
    let foreign = start(&mut foreign_cache, EXPIRY);
    assert!(!cache.abort(&foreign));
    assert!(cache.finish(&foreign, checked(EXPIRY)).is_none());
    assert!(cache.abort(&local));
    let new = start(&mut cache, EXPIRY);
    assert!(!new.key().matches(local.key()));
    assert!(cache.finish(&local, failure(true)).is_none());
    // Admission abort did not record an attempted timestamp or erase balances.
    let receipt = cache.finish(&new, failure(false)).unwrap();
    assert_eq!(receipt.observed_at.as_deref(), Some(START));
    assert_eq!(receipt.remaining_credits, Some(20.0));
    assert_eq!(receipt.attempted_at.as_deref(), Some(EXPIRY));
}

#[test]
fn unavailable_without_success_reports_unknown_and_never_fabricates_a_zero() {
    let mut cache = ScrydexUsageCache::default();
    let missing = ScrydexUsageCache::not_configured();
    assert_eq!(missing.attempt_state, "not-configured");
    assert_eq!(missing.attempted_at, None);
    let started = start(&mut cache, START);
    let receipt = cache.finish(&started, failure(false)).unwrap();
    assert_eq!(receipt.credit_state, "unknown");
    assert_eq!(receipt.remaining_credits, None);
    assert!(matches!(receipt.billing_period, Some(None)));
    assert_eq!(receipt.observed_at, None);
    assert_eq!(receipt.lag_category, "unobserved");
}

#[test]
fn invalid_clock_never_authorizes_a_refresh_and_future_observation_is_not_fresh() {
    let mut cache = ScrydexUsageCache::default();
    assert!(matches!(
        cache.read("not a date", ORDINARY),
        ReadPlan::ClockUnavailable
    ));
    let future = start(&mut cache, EXPIRY);
    cache.finish(&future, checked(EXPIRY)).unwrap();
    assert!(matches!(
        cache.read(START, ReadMode::Diagnostic),
        ReadPlan::DiagnosticUnavailable
    ));
    assert!(matches!(cache.read(START, ORDINARY), ReadPlan::Start(_)));
}
