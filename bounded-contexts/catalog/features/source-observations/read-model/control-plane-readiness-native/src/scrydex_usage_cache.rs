//! Retained Scrydex readiness observations for one installed adapter instance.
//! The owner executes the refresh under existing provider admission and drives
//! it to completion. This state neither acquires credentials nor sends traffic.

use std::sync::Arc;

use catalog_scope_sync_count_quote::{RedactedScrydexUsage, ScrydexCreditState};
use time::{Duration, OffsetDateTime, format_description::well_known::Rfc3339};

use crate::readiness::{BillingPeriodObservation, ProviderUsageObservation};

const FRESH_SECONDS: i64 = 15 * 60;
const UNAVAILABLE_SECONDS: i64 = 60 * 60;
const CREDENTIAL_MISSING: &str =
    "Scrydex usage check skipped because API key or team ID is missing.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RefreshPurpose {
    Readiness,
    Bootstrap,
}

#[derive(Clone, Copy)]
pub enum ReadMode {
    Diagnostic,
    Ordinary(RefreshPurpose),
}

pub enum ReadPlan {
    Cached(Box<ProviderUsageObservation>),
    Start(Refresh),
    Join(RefreshKey),
    DiagnosticUnavailable,
    ClockUnavailable,
}

#[derive(Clone)]
pub struct RefreshKey(Arc<RefreshIdentity>);

impl RefreshKey {
    pub fn matches(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

struct RefreshIdentity {
    attempted_at: String,
    purpose: RefreshPurpose,
}

/// Completion authority for an individual in-process cache slot, not send
/// authority. Joiners never receive one of these.
pub struct Refresh {
    key: RefreshKey,
}

impl Refresh {
    pub fn key(&self) -> &RefreshKey {
        &self.key
    }

    pub fn purpose(&self) -> RefreshPurpose {
        self.key.0.purpose
    }
}

#[derive(Clone, Copy)]
pub enum CreditState {
    Available,
    Low,
    Exhausted,
    Unknown,
}

impl CreditState {
    fn label(self) -> &'static str {
        match self {
            Self::Available => "available",
            Self::Low => "low",
            Self::Exhausted => "exhausted",
            Self::Unknown => "unknown",
        }
    }
}

/// Only already-sanitized values from the provider owner are accepted.
#[derive(Clone)]
pub struct CheckedUsage {
    pub observed_at: String,
    pub credit_state: CreditState,
    pub total_credits: Option<u64>,
    pub remaining_credits: Option<u64>,
    pub used_credits: Option<u64>,
    pub billing_period: Option<BillingPeriodObservation>,
    pub diagnostic: String,
}

impl CheckedUsage {
    /// Decode a successful, already-authorized usage response. The two times
    /// describe different observations: billing-period validation at decode
    /// time, and the timestamp the owner attaches to the checked receipt.
    pub fn from_scrydex_response(
        body: &serde_json::Value,
        checked_at_ms: i64,
        observed_at: String,
    ) -> Self {
        let usage = RedactedScrydexUsage::from_success(body, checked_at_ms);
        let state = usage.credit_state();
        let diagnostic = match state {
            ScrydexCreditState::Exhausted => {
                "Scrydex account credits are exhausted; stop paid imports until operators review credits and overage posture."
            }
            ScrydexCreditState::Unknown => {
                "Scrydex account usage response did not include remaining-credit evidence for the current billing period."
            }
            _ if usage
                .overage_credits_consumed
                .is_some_and(|overage| overage > 0) =>
            {
                "Scrydex reports overage credits consumed this billing period, so the period allowance is unreported; operators should review plan and overage posture."
            }
            _ if usage.total_credits.is_none() => {
                "Scrydex account usage response did not include consumed and overage credit evidence, so the period allowance is unreported."
            }
            ScrydexCreditState::Low => {
                "Scrydex account credits are low; operators should review call budgets before running imports."
            }
            ScrydexCreditState::Available => {
                "Scrydex account usage check completed with redacted credit evidence."
            }
        };
        Self {
            observed_at,
            credit_state: match state {
                ScrydexCreditState::Available => CreditState::Available,
                ScrydexCreditState::Low => CreditState::Low,
                ScrydexCreditState::Exhausted => CreditState::Exhausted,
                ScrydexCreditState::Unknown => CreditState::Unknown,
            },
            total_credits: usage.total_credits,
            remaining_credits: usage.remaining_credits,
            used_credits: usage.used_credits,
            billing_period: usage.billing_period.and_then(|period| {
                Some(BillingPeriodObservation {
                    starts_at: iso_millis(period.starts_at_ms)?,
                    ends_at: iso_millis(period.ends_at_ms)?,
                    overage_credits_consumed: period.overage_credits_consumed as f64,
                })
            }),
            diagnostic: diagnostic.into(),
        }
    }
}

fn iso_millis(ms: i64) -> Option<String> {
    let time = OffsetDateTime::from_unix_timestamp_nanos(i128::from(ms) * 1_000_000).ok()?;
    let year = time.year();
    let year = if (0..=9999).contains(&year) {
        format!("{year:04}")
    } else {
        format!("{year:+07}")
    };
    Some(format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        time.month() as u8,
        time.day(),
        time.hour(),
        time.minute(),
        time.second(),
        time.millisecond(),
    ))
}

pub enum CompletedUsage {
    Checked(CheckedUsage),
    Unavailable {
        code: Option<String>,
        degraded_diagnostic: Option<String>,
        credit_diagnostic: Option<String>,
    },
}

struct Attempt {
    attempted_at: String,
    status: AttemptStatus,
}

enum AttemptStatus {
    Checked,
    Unavailable {
        code: Option<String>,
        diagnostic: Option<String>,
    },
}

#[derive(Default)]
pub struct ScrydexUsageCache {
    latest: Option<Attempt>,
    last_checked: Option<CheckedUsage>,
    pending: Option<RefreshKey>,
}

impl ScrydexUsageCache {
    pub fn read(&mut self, now: &str, mode: ReadMode) -> ReadPlan {
        let Ok(current) = OffsetDateTime::parse(now, &Rfc3339) else {
            return ReadPlan::ClockUnavailable;
        };
        if self.latest.as_ref().is_some_and(|latest| {
            OffsetDateTime::parse(&latest.attempted_at, &Rfc3339)
                .is_ok_and(|at| at <= current && current - at < Duration::seconds(FRESH_SECONDS))
        }) {
            return ReadPlan::Cached(Box::new(self.snapshot()));
        }
        let ReadMode::Ordinary(purpose) = mode else {
            return ReadPlan::DiagnosticUnavailable;
        };
        if let Some(pending) = &self.pending {
            return ReadPlan::Join(pending.clone());
        }
        let key = RefreshKey(Arc::new(RefreshIdentity {
            attempted_at: now.into(),
            purpose,
        }));
        self.pending = Some(key.clone());
        ReadPlan::Start(Refresh { key })
    }

    pub fn finish(
        &mut self,
        refresh: &Refresh,
        result: CompletedUsage,
    ) -> Option<ProviderUsageObservation> {
        if !self.abort(refresh) {
            return None;
        }
        self.complete(refresh.key.0.attempted_at.clone(), result);
        Some(self.snapshot())
    }

    /// An observation made beside this slot, as for one import plan. It is told
    /// with the last checked one, and readers of the slot never see it.
    pub fn beside(&self, attempted_at: String, result: CompletedUsage) -> ProviderUsageObservation {
        let mut own = Self {
            last_checked: self.last_checked.clone(),
            ..Self::default()
        };
        own.complete(attempted_at, result);
        own.snapshot()
    }

    fn complete(&mut self, attempted_at: String, result: CompletedUsage) {
        let status = match result {
            CompletedUsage::Checked(checked) => {
                self.last_checked = Some(checked);
                AttemptStatus::Checked
            }
            CompletedUsage::Unavailable {
                code,
                degraded_diagnostic,
                credit_diagnostic,
            } => AttemptStatus::Unavailable {
                code,
                diagnostic: degraded_diagnostic.or(credit_diagnostic),
            },
        };
        self.latest = Some(Attempt {
            attempted_at,
            status,
        });
    }

    /// A refused launch or admission error is not a completed provider attempt
    /// and must not replace either timestamp. A waiting request timing out is
    /// not grounds to abort a refresh the owner is still running.
    pub fn abort(&mut self, refresh: &Refresh) -> bool {
        if self
            .pending
            .as_ref()
            .is_some_and(|key| key.matches(refresh.key()))
        {
            self.pending = None;
            true
        } else {
            false
        }
    }

    pub fn not_configured() -> ProviderUsageObservation {
        Self::default().snapshot()
    }

    fn snapshot(&self) -> ProviderUsageObservation {
        let checked = self.last_checked.as_ref();
        let retained_state = checked.map_or(CreditState::Unknown, |checked| checked.credit_state);
        let (state, attempt_state, code, diagnostic) =
            match self.latest.as_ref().map(|attempt| &attempt.status) {
                None => (
                    CreditState::Unknown,
                    "not-configured",
                    Some("credential-missing".into()),
                    Some(CREDENTIAL_MISSING.into()),
                ),
                Some(AttemptStatus::Checked) => (
                    retained_state,
                    "checked",
                    None,
                    checked.map(|checked| checked.diagnostic.clone()),
                ),
                Some(AttemptStatus::Unavailable { code, diagnostic }) => (
                    if code.as_deref() == Some("scrydex-credit-exhausted") {
                        CreditState::Exhausted
                    } else {
                        retained_state
                    },
                    "unavailable",
                    code.clone(),
                    diagnostic.clone(),
                ),
            };
        ProviderUsageObservation {
            provider_key: "scrydex".into(),
            credit_unit: "credits".into(),
            credit_state: state.label().into(),
            total_credits: checked
                .and_then(|checked| checked.total_credits)
                .map(|n| n as f64),
            remaining_credits: checked
                .and_then(|checked| checked.remaining_credits)
                .map(|n| n as f64),
            used_credits: checked
                .and_then(|checked| checked.used_credits)
                .map(|n| n as f64),
            billing_period: Some(checked.and_then(|checked| checked.billing_period.clone())),
            observed_at: checked.map(|checked| checked.observed_at.clone()),
            attempted_at: self
                .latest
                .as_ref()
                .map(|attempt| attempt.attempted_at.clone()),
            attempt_state: attempt_state.into(),
            provider_updated_at: None,
            lag_category: if checked.is_some() {
                "documented-window"
            } else {
                "unobserved"
            }
            .into(),
            diagnostic_code: code,
            diagnostic,
            fresh_within_seconds: FRESH_SECONDS as f64,
            unavailable_after_seconds: UNAVAILABLE_SECONDS as f64,
        }
    }
}

#[cfg(test)]
mod tests;
