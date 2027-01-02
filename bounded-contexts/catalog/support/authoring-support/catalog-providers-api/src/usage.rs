//! The account of Scrydex as this process last saw it: one check for a quarter of an hour, whoever asks.
//! `createScrydexUsageObservationCache` of `providers/scrydex/adapter.ts`.

use crate::{
    ledger,
    scrydex::{NO_CREDITS, Outcome, Scrydex},
};
use catalog_control_plane_readiness::{
    readiness::ProviderUsageObservation,
    scrydex_usage_cache::{ReadMode, ReadPlan, Refresh, RefreshPurpose, ScrydexUsageCache},
};
use catalog_scope_sync_count_quote::CountAccountSlot;
use chase_sets_api_mounts::Failed;
use chase_sets_catalog_api::dates;
use chase_sets_catalog_sync_scope_planner::gates;
use chase_sets_event_store::Pool;
use chase_sets_projection_runner::time;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use tokio::sync::watch;

/// What the account was last seen as, and after how many seconds Scrydex wants to be asked again.
pub struct Usage {
    pub seen: ProviderUsageObservation,
    retry_after: Option<u64>,
}

/// What everybody who waits for a check is told. The words say why it failed.
type Told = Option<Result<Arc<Usage>, String>>;

#[derive(Default)]
struct Seen {
    cache: ScrydexUsageCache,
    retry_after: Option<u64>,
    /// The check under way.
    waiting: Option<watch::Receiver<Told>>,
}

pub struct Account {
    /// None where there is no key to ask with. Nobody is asked then, and nothing is kept.
    scrydex: Option<Scrydex>,
    slot: CountAccountSlot,
    db: Pool,
    seen: Mutex<Seen>,
}

impl Account {
    pub fn new(scrydex: Option<Scrydex>, slot: CountAccountSlot, db: Pool) -> Self {
        Self {
            scrydex,
            slot,
            db,
            seen: Mutex::default(),
        }
    }

    /// Who is asked for it, and for the sets it pays for.
    pub fn scrydex(&self) -> Option<&Scrydex> {
        self.scrydex.as_ref()
    }

    /// Where its credits are counted.
    pub fn slot(&self) -> &CountAccountSlot {
        &self.slot
    }

    fn seen(&self) -> MutexGuard<'_, Seen> {
        // Nothing is left half written in it.
        self.seen.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Asks Scrydex where the last check is older than its quarter of an hour, and joins a check that is
    /// under way. A check goes on when who asked for it has left.
    pub async fn usage(self: &Arc<Self>) -> Result<Arc<Usage>, Failed> {
        if self.scrydex.is_none() {
            return Ok(Arc::new(Usage::without_a_key()));
        }
        let mut waiting = {
            let mut seen = self.seen();
            let now = time::iso(dates::now()).ok_or_else(ended)?;
            match seen
                .cache
                .read(&now, ReadMode::Ordinary(RefreshPurpose::Readiness))
            {
                ReadPlan::Cached(last) => {
                    return Ok(Arc::new(Usage {
                        seen: *last,
                        retry_after: seen.retry_after,
                    }));
                }
                ReadPlan::Join(_) => seen.waiting.clone().ok_or_else(ended)?,
                ReadPlan::Start(refresh) => {
                    let (tell, waiting) = watch::channel(None);
                    seen.waiting = Some(waiting.clone());
                    let check = Check {
                        account: Arc::clone(self),
                        refresh,
                    };
                    tokio::spawn(check.run(tell));
                    waiting
                }
                ReadPlan::DiagnosticUnavailable | ReadPlan::ClockUnavailable => {
                    return Err(ended());
                }
            }
        };
        let told = waiting.wait_for(Option::is_some).await;
        let told = told.map_err(|_| ended())?.clone();
        told.ok_or_else(ended)?.map_err(Failed)
    }
}

impl Account {
    /// Asks Scrydex now, for who plans what to import. It is kept with every other check, and whoever asks for
    /// the last one is not told of it. It goes on when who asked for it has left.
    pub async fn live(self: &Arc<Self>) -> Result<Usage, Failed> {
        let account = Arc::clone(self);
        let check = tokio::spawn(async move {
            let Some(scrydex) = &account.scrydex else {
                return Ok(Usage::without_a_key());
            };
            let attempted = time::iso(dates::now()).ok_or_else(ended)?;
            let Outcome { usage, retry_after } = scrydex.check().await;
            let seen = account.seen().cache.beside(attempted, usage);
            ledger::keep(&account.db, &account.slot, &seen).await?;
            Ok(Usage { seen, retry_after })
        });
        check.await.map_err(|_| ended())?
    }
}

fn ended() -> Failed {
    Failed("a check of Scrydex's account ended without an answer".into())
}

/// One check. Dropped before its end, as when the host stops, it makes room for the next.
struct Check {
    account: Arc<Account>,
    refresh: Refresh,
}

impl Check {
    async fn run(self, tell: watch::Sender<Told>) {
        let Some(scrydex) = &self.account.scrydex else {
            return;
        };
        let Outcome { usage, retry_after } = scrydex.check().await;
        let checked = {
            let mut seen = self.account.seen();
            seen.retry_after = retry_after;
            seen.waiting = None;
            seen.cache.finish(&self.refresh, usage)
        };
        let Some(seen) = checked else { return };
        // Whoever asks from now on is told what was seen, whether or not it can be kept.
        let kept = ledger::keep(&self.account.db, &self.account.slot, &seen).await;
        let told = kept.map(|()| Arc::new(Usage { seen, retry_after }));
        tell.send_replace(Some(told.map_err(|Failed(why)| why)));
    }
}

impl Drop for Check {
    fn drop(&mut self) {
        let mut seen = self.account.seen();
        if seen.cache.abort(&self.refresh) {
            seen.waiting = None;
        }
    }
}

const CHECKED: &str = "Scrydex account usage check completed with redacted credit evidence.";
const LAGS: &str =
    "Scrydex usage is account-level and may lag live imports by 20-30 minutes per provider policy.";

impl Usage {
    /// Where there is no key to ask with, so that nobody is asked.
    pub fn without_a_key() -> Self {
        Self {
            seen: ScrydexUsageCache::not_configured(),
            retry_after: None,
        }
    }

    pub fn has_no_key(&self) -> bool {
        self.seen.attempt_state == "not-configured"
    }

    fn code(&self) -> Option<&str> {
        self.seen.diagnostic_code.as_deref()
    }

    /// What goes with each estimate of what an import would ask Scrydex for: `getScrydexUsageReadiness`.
    pub fn planned(&self) -> gates::Usage<'_> {
        let says = self.seen.diagnostic.as_deref();
        if self.seen.attempt_state == "checked" {
            return gates::Usage {
                check: "checked",
                credits: says,
                degraded: Some(LAGS),
            };
        }
        if self.has_no_key() {
            return gates::Usage {
                check: "unavailable",
                credits: says,
                degraded: None,
            };
        }
        gates::Usage {
            check: "unavailable",
            credits: (self.code() == Some("scrydex-credit-exhausted")).then_some(NO_CREDITS),
            degraded: says,
        }
    }

    /// What is told of a key that Scrydex did not take, or that is not there: the place of the words in the units'
    /// file.
    pub fn refusal(&self) -> Option<usize> {
        match self.code() {
            Some("credential-invalid") => Some(0),
            Some("adapter-authentication-failed") => Some(1),
            Some("credential-missing") => Some(2),
            _ => None,
        }
    }

    /// `scrydexUsageTransportDiagnostics`
    pub fn diagnostics(&self) -> Vec<Value> {
        if self.has_no_key() {
            return Vec::new();
        }
        let is_checked = self.seen.attempt_state == "checked";
        let says = self.seen.diagnostic.as_deref();
        // One that failed tells nothing of the credits, but that there are none.
        let state = match self.code() {
            Some("scrydex-credit-exhausted") => "exhausted",
            _ if is_checked => self.seen.credit_state.as_str(),
            _ => "unknown",
        };
        let severity = match state {
            "exhausted" => "error",
            _ if self.refusal().is_some() => "error",
            _ if is_checked => "info",
            _ => "warning",
        };
        let mut told = vec![if is_checked {
            json!({ "code": "scrydex-account-usage-checked", "severity": severity, "message": CHECKED })
        } else {
            json!({
                "code": self.code().unwrap_or("scrydex-account-usage-unavailable"),
                "severity": severity,
                "message": says.unwrap_or("Scrydex account usage check is unavailable."),
                "retryAfterSeconds": self.retry_after,
            })
        }];
        let credits = |code: &str, severity: &str, message: &str| json!({ "code": code, "severity": severity, "message": message });
        match state {
            "low" => told.push(credits(
                "scrydex-credit-low",
                "warning",
                says.unwrap_or("Scrydex account credits are low."),
            )),
            "exhausted" => told.push(credits(
                "scrydex-credit-exhausted",
                "error",
                if is_checked {
                    says.unwrap_or("Scrydex account credits are exhausted.")
                } else {
                    NO_CREDITS
                },
            )),
            _ => {}
        }
        if is_checked {
            told.push(credits("scrydex-account-usage-stale-window", "info", LAGS));
        }
        told
    }
}

#[cfg(test)]
pub mod tests;
