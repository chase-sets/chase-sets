//! Retain a supervised Scrydex usage snapshot through Catalog's existing Count
//! ledger writer. The host supplies the configured account slot and opens the
//! one ledger session; this binding adds no SQL, connection, or slot policy.

use std::future::Future;

use catalog_scope_sync_count_quote::{
    CountAccountSlot, CountLedgerAdmissionTransaction, CountLedgerWriteError,
    CountUsageObservationAttempt, ScrydexCountUsageObservation,
    retain_count_capture_usage_observation,
};
use serde_json::{
    json,
    value::{RawValue, to_raw_value},
};

use crate::readiness::{BillingPeriodObservation, ProviderUsageObservation};

const SAFE_INTEGER: f64 = 9_007_199_254_740_991.;

#[derive(Debug, PartialEq, Eq)]
pub enum ScrydexUsageLedgerError<E> {
    /// The slot does not permit retention, or the snapshot is not one the
    /// supervised Scrydex cache produces. No ledger session was opened.
    Refused,
    /// The host could not open the ledger session; nothing was written.
    Open(E),
    /// The existing writer's outcome, including ambiguous commit errors.
    /// Callers must not retry a commit error automatically.
    Ledger(CountLedgerWriteError<E>),
}

/// The only fields the Count ledger retains. Diagnostics and freshness
/// windows are readiness-only and never stored.
struct LedgerEntry {
    total_credits: Option<u64>,
    remaining_credits: Option<u64>,
    used_credits: Option<u64>,
    observed_at: Option<String>,
    attempted_at: Option<String>,
    billing_period: Option<Box<RawValue>>,
    attempt: CountUsageObservationAttempt,
}

impl LedgerEntry {
    fn from_snapshot(snapshot: &ProviderUsageObservation) -> Option<Self> {
        if snapshot.provider_key != "scrydex" || snapshot.credit_unit != "credits" {
            return None;
        }
        let attempt = match snapshot.attempt_state.as_str() {
            "checked" => CountUsageObservationAttempt::Checked,
            "unavailable" => CountUsageObservationAttempt::Unavailable,
            "not-configured" => CountUsageObservationAttempt::NotConfigured,
            _ => return None,
        };
        Some(Self {
            total_credits: credits(snapshot.total_credits)?,
            remaining_credits: credits(snapshot.remaining_credits)?,
            used_credits: credits(snapshot.used_credits)?,
            // Timestamp and period validity stay with the writer, which keeps
            // the incumbent's unavailable fallback for an invalid observation.
            observed_at: snapshot.observed_at.clone(),
            // The writer dates an attempt without a valid instant when it retains it.
            attempted_at: snapshot.attempted_at.clone(),
            billing_period: match snapshot.billing_period.as_ref().and_then(Option::as_ref) {
                Some(period) => Some(period_json(period)?),
                None => None,
            },
            attempt,
        })
    }

    fn observation(&self) -> ScrydexCountUsageObservation<'_> {
        ScrydexCountUsageObservation {
            total_credits: self.total_credits,
            remaining_credits: self.remaining_credits,
            used_credits: self.used_credits,
            observed_at: self.observed_at.as_deref(),
            billing_period: self.billing_period.as_deref(),
            attempt: self.attempt,
            attempted_at: self.attempted_at.as_deref(),
        }
    }
}

/// Counters arrive as JSON numbers widened from the cache's integers. Anything
/// not exactly representable as one is not a supervised Scrydex snapshot.
fn whole(value: f64) -> Option<u64> {
    (value.is_finite() && value.fract() == 0. && (0. ..=SAFE_INTEGER).contains(&value))
        .then_some(value as u64)
}

fn credits(value: Option<f64>) -> Option<Option<u64>> {
    match value {
        None => Some(None),
        Some(value) => whole(value).map(Some),
    }
}

fn period_json(period: &BillingPeriodObservation) -> Option<Box<RawValue>> {
    to_raw_value(&json!({
        "startsAt": period.starts_at,
        "endsAt": period.ends_at,
        "overageCreditsConsumed": whole(period.overage_credits_consumed)?,
    }))
    .ok()
}

/// Retain one ordinary supervised snapshot. Refusals happen before `open` is
/// called; once opened, the existing writer owns locking, appending every read,
/// the usage authority summary, and commit or rollback. Diagnostic readouts must not be passed here.
///
/// Not production parity: the incumbent `retainUsage` appends in every
/// environment, but this native path inherits the writer's staging-only
/// preparation fence. A production cutover needs separately authorized
/// production retention, not a caller-side bypass of this refusal.
pub async fn retain_scrydex_usage_observation<E, T, F, Fut>(
    slot: &CountAccountSlot,
    snapshot: &ProviderUsageObservation,
    open: F,
) -> Result<(), ScrydexUsageLedgerError<E>>
where
    T: CountLedgerAdmissionTransaction<E>,
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<T, E>>,
{
    if !slot.permits_preparation() {
        return Err(ScrydexUsageLedgerError::Refused);
    }
    let entry = LedgerEntry::from_snapshot(snapshot).ok_or(ScrydexUsageLedgerError::Refused)?;
    let tx = open().await.map_err(ScrydexUsageLedgerError::Open)?;
    retain_count_capture_usage_observation(tx, slot, &entry.observation())
        .await
        .map_err(ScrydexUsageLedgerError::Ledger)
}
