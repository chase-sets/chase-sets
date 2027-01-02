//! What Scrydex says of the account's credits, asked before each import is planned.
//! `getScrydexUsageReadiness` of `providers/scrydex/adapter.ts`.
use crate::{EXHAUSTED, Scrydex, Unread, now};
use catalog_control_plane_readiness::scrydex_usage_cache::{
    CheckedUsage, CompletedUsage, ScrydexUsageCache,
};
pub use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_ledger::{ScrydexUsageLedgerError, retain_scrydex_usage_observation},
};
pub use catalog_scope_sync_count_quote::CountAccountSlot;
use chase_sets_catalog_sync_scope_planner::gates;
use chase_sets_projection_runner::time;
use std::time::Duration;
use tokio::time::Instant;

pub(crate) const USAGE: &str = "https://api.scrydex.com/account/v1/usage";
/// The longest a check may take, connecting and reading its answer included.
const LONGEST: Duration = Duration::from_secs(20);
/// Far above what is told of an account.
const LARGEST: usize = 1 << 20;

/// The Catalog's one revision of the account, `countAccountRevision`.
const REVISION: &str = "runtime";

/// What is told of an account without credits beside why the request was refused.
const NO_CREDITS: &str = "Scrydex account credits appear exhausted; imports should remain stopped until operators review plan and overage posture.";
const UNCHECKED: &str =
    "Scrydex account usage check failed before returning redacted credit evidence.";
const LAGS: &str =
    "Scrydex usage is account-level and may lag live imports by 20-30 minutes per provider policy.";

/// Where the checks of the account are kept. None where none may be kept natively, which is everywhere
/// but in staging and production.
pub fn slot(environment: &str) -> Option<CountAccountSlot> {
    let slot = CountAccountSlot::from_configuration(environment, REVISION);
    slot.keeps_usage().then_some(slot)
}

/// How a check ended, and after how many seconds Scrydex wants to be asked again if it said so.
pub struct Outcome {
    pub usage: CompletedUsage,
    pub retry_after: Option<u64>,
}

impl Scrydex {
    pub async fn check(&self) -> Outcome {
        let until = Instant::now() + LONGEST;
        let (code, says, retry_after) = match self.read(USAGE, LARGEST, until).await {
            Ok((body, _)) => match time::iso(now()) {
                Some(observed_at) => {
                    let checked = CheckedUsage::from_scrydex_response(&body, now(), observed_at);
                    return Outcome {
                        usage: CompletedUsage::Checked(checked),
                        retry_after: None,
                    };
                }
                None => ("provider-degraded", UNCHECKED.to_owned(), None),
            },
            Err(Unread::Refused(refusal)) => (refusal.code, refusal.says, refusal.retry_after),
            Err(_) => ("provider-degraded", UNCHECKED.to_owned(), None),
        };
        Outcome {
            usage: CompletedUsage::Unavailable {
                code: Some(code.to_owned()),
                degraded_diagnostic: Some(says),
                credit_diagnostic: (code == EXHAUSTED).then(|| NO_CREDITS.to_owned()),
            },
            retry_after,
        }
    }

    /// A check made for one import, as it is kept: `readLive`. None where the clock says no time.
    pub async fn live(&self) -> Option<ProviderUsageObservation> {
        let attempted = time::iso(now())?;
        let Outcome { usage, .. } = self.check().await;
        Some(ScrydexUsageCache::default().beside(attempted, usage))
    }
}

/// What goes with the estimate of an import that is planned after this check.
pub fn planned(seen: &ProviderUsageObservation) -> gates::Usage<'_> {
    let says = seen.diagnostic.as_deref();
    if seen.attempt_state == "checked" {
        return gates::Usage {
            check: "checked",
            credits: says,
            degraded: Some(LAGS),
        };
    }
    let is_exhausted = seen.diagnostic_code.as_deref() == Some(EXHAUSTED);
    gates::Usage {
        check: "unavailable",
        credits: is_exhausted.then_some(NO_CREDITS),
        degraded: says,
    }
}
