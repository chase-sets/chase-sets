//! Discovery's scheduled Google Shopping jobs. Each looks for the feed rows Google should
//! be told about again, or asked about, and queues one job for the lanes that do so.
//! Neither reaches Google itself.
#[cfg(feature = "native-postgres")]
pub mod postgres;

#[cfg(test)]
mod issues;
#[cfg(test)]
mod progress;
#[cfg(test)]
mod row_tests;
#[cfg(test)]
mod rows;
#[cfg(test)]
mod tests;

pub use chase_sets_google_merchant::Mode;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::Duration;

/// `GOOGLE_SHOPPING_SYSTEM_CONTEXT`.
pub(crate) const TENANT: &str = "tnt_discovery";
pub(crate) const USER: &str = "usr_discovery_google_shopping_system";
pub(crate) const ACCOUNT: &str = "acc_discovery_google_shopping_system";

pub(crate) const INCREMENTAL: &str = "incremental-sync";
pub(crate) const DIAGNOSTICS: &str = "diagnostics-refresh";
/// Why maintenance names a listing: Google still has it, or will soon forget it.
pub(crate) const CLEANUP: &str = "stale-cleanup";
pub(crate) const REFRESH: &str = "scheduled-refresh";
pub(crate) const MAINTENANCE_QUEUED: &str = "Google Shopping scheduled maintenance sync queued.";
pub(crate) const DIAGNOSTICS_QUEUED: &str = "Google Shopping scheduled diagnostics refresh queued.";

/// What the worker's environment says of both jobs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Settings {
    pub(crate) mode: Mode,
    pub(crate) maintenance_batch: i64,
    pub(crate) refresh_window: Duration,
    pub(crate) diagnostics_batch: i64,
}

impl Settings {
    /// `GOOGLE_SHOPPING_MAINTENANCE_BATCH_SIZE`, `GOOGLE_SHOPPING_REFRESH_WINDOW_DAYS` and
    /// `GOOGLE_SHOPPING_DIAGNOSTICS_BATCH_SIZE` as the environment has them, in any size.
    pub fn new(
        mode: Mode,
        maintenance_batch: f64,
        refresh_window_days: f64,
        diagnostics_batch: f64,
    ) -> Self {
        Self {
            mode,
            maintenance_batch: batch(maintenance_batch),
            refresh_window: window(refresh_window_days),
            diagnostics_batch: batch(diagnostics_batch),
        }
    }
}

/// `normalizeBatchSize`.
fn batch(given: f64) -> i64 {
    if given.is_finite() {
        given.floor().clamp(1.0, 500.0) as i64
    } else {
        100
    }
}

/// `normalizePositiveInteger`, of days. No row is older than a century, and the incumbent
/// fails on a window that begins before the year 0.
fn window(days: f64) -> Duration {
    let whole = days.floor();
    let days = if whole.is_finite() && whole > 0.0 {
        whole.min(36_525.0)
    } else {
        25.0
    };
    Duration::from_secs(days as u64 * 86_400)
}

/// A job for a lane, as it is queued.
#[derive(Debug, PartialEq)]
pub struct Queued {
    pub(crate) kind: &'static str,
    pub(crate) payload: Value,
    total: usize,
    message: &'static str,
}

impl Queued {
    /// `googleShoppingSyncProgress` of a job no lane has started.
    pub(crate) fn progress(&self) -> Value {
        json!({
            "phase": "queued",
            "completed": 0,
            "total": self.total,
            "currentRowId": null,
            "submitted": 0,
            "skipped": 0,
            "deleted": 0,
            "failed": 0,
            "excluded": 0,
            "message": self.message,
        })
    }

    /// `toDurableJobPublicSnapshot` of its row, the times as `toISOString` writes them.
    pub(crate) fn snapshot(&self, job: &str, created_at: &str, updated_at: &str) -> Value {
        json!({
            "jobId": job,
            "jobKind": self.kind,
            "status": "queued",
            "progress": self.progress(),
            "result": null,
            "errorMessage": null,
            "createdAt": created_at,
            "startedAt": null,
            "completedAt": null,
            "updatedAt": updated_at,
        })
    }
}

/// `enqueueIncrementalSyncJob`: a sync of these listings, each named once with all the
/// reasons it was given with, None when there are none.
pub(crate) fn incremental<'a>(
    mode: Mode,
    requests: impl IntoIterator<Item = (&'a str, Vec<&'a str>)>,
    message: &'static str,
) -> Option<Queued> {
    let mut listings = Vec::new();
    let mut reasons = BTreeMap::new();
    for (listing, given) in requests {
        let known: &mut Vec<_> = reasons.entry(listing).or_insert_with(|| {
            listings.push(listing);
            Vec::new()
        });
        for reason in given {
            if !known.contains(&reason) {
                known.push(reason);
            }
        }
    }
    if listings.is_empty() {
        return None;
    }
    Some(Queued {
        kind: INCREMENTAL,
        payload: json!({
            "mode": mode.name(),
            "batchSize": listings.len(),
            "listingIds": listings,
            "reasonsByListingId": reasons,
            "requestedByUserId": USER,
            "requestedForAccountId": ACCOUNT,
        }),
        total: listings.len(),
        message,
    })
}

/// The sync of what maintenance found. Each list names a listing once, but a row that
/// changed between the two reads is in both.
pub(crate) fn maintenance(mode: Mode, cleanup: &[String], refresh: &[String]) -> Option<Queued> {
    let found = [(cleanup, CLEANUP), (refresh, REFRESH)]
        .into_iter()
        .flat_map(|(listings, why)| listings.iter().map(move |id| (id.as_str(), vec![why])));
    incremental(mode, found, MAINTENANCE_QUEUED)
}

/// `processScheduledDiagnosticsRefresh`'s job for the rows Google was sent, None when there
/// are none.
pub(crate) fn diagnostics(mode: Mode, batch: i64, rows: usize) -> Option<Queued> {
    (rows > 0).then(|| Queued {
        kind: DIAGNOSTICS,
        payload: json!({
            "mode": mode.name(),
            "batchSize": batch,
            "requestedByUserId": USER,
            "requestedForAccountId": ACCOUNT,
        }),
        total: rows,
        message: DIAGNOSTICS_QUEUED,
    })
}

/// The `EventStoreContext` the queued job keeps.
pub(crate) fn context() -> Value {
    json!({
        "tenantId": TENANT,
        "audit": { "performedByUserId": USER, "forAccountId": ACCOUNT },
    })
}

/// `emitDurableJobWorkSignal`'s envelope for a job's first event.
pub(crate) fn notification(job: &str, emitted_at: &str) -> Value {
    json!({
        "schemaVersion": 1,
        "payloadVersion": 1,
        "kind": "durable-job.event",
        "source": "durable-job-store",
        "emittedAt": emitted_at,
        "payload": { "jobId": job, "sequence": 1 },
    })
}
