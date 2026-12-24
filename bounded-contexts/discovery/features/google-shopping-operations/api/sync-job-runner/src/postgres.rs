use crate::{Queued, Settings, context, diagnostics, maintenance, notification};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::{Job, Schedule, run_job_fenced},
    row::iso_millis,
};
use std::{
    num::NonZeroU32,
    sync::OnceLock,
    time::{Duration, SystemTime},
};

/// `listGoogleShoppingCleanupCandidates`, of what a job is queued from.
pub(crate) const STALE: &str = "SELECT listing_id
     FROM discovery_google_shopping_feed_rows
     WHERE last_submitted_payload_hash IS NOT NULL
       AND delete_submitted_at IS NULL
       AND (tombstone_status <> 'live' OR eligibility_status <> 'eligible')
     ORDER BY updated_at ASC, row_id ASC
     LIMIT $1";
/// `listGoogleShoppingRefreshCandidates`, likewise.
pub(crate) const AGING: &str = "SELECT listing_id
     FROM discovery_google_shopping_feed_rows
     WHERE eligibility_status = 'eligible'
       AND tombstone_status = 'live'
       AND payload IS NOT NULL
       AND payload_hash IS NOT NULL
       AND last_submitted_payload_hash IS NOT NULL
       AND delete_submitted_at IS NULL
       AND COALESCE(last_accepted_at, last_submitted_at) IS NOT NULL
       AND COALESCE(last_accepted_at, last_submitted_at) <= $1::timestamptz
     ORDER BY COALESCE(last_accepted_at, last_submitted_at) ASC, row_id ASC
     LIMIT $2";
/// `countGoogleShoppingDiagnosticsCandidates`.
pub(crate) const SUBMITTED: &str = "SELECT COUNT(*)::integer AS total
     FROM discovery_google_shopping_feed_rows
     WHERE last_submitted_payload_hash IS NOT NULL
       AND delete_submitted_at IS NULL";
/// The durable job store's enqueue, which also names the job (`createInternalId`).
pub(crate) const JOB: &str = "INSERT INTO discovery_google_shopping_sync_jobs (
           job_id,
           job_kind,
           status,
           payload,
           progress,
           event_context,
           created_at,
           updated_at
         ) VALUES ('job_' || gen_random_uuid()::text, $1, 'queued', $2::jsonb, $3::jsonb, $4::jsonb, now(), now())
         RETURNING job_id, created_at, updated_at";
/// The job store's `appendEvent`, of a job's first event.
pub(crate) const JOB_EVENT: &str = "INSERT INTO discovery_google_shopping_sync_job_events (
         job_id,
         sequence,
         event_name,
         snapshot,
         created_at
       )
       VALUES ($1, 1, 'status', $2::jsonb, now())";
/// The runtime's channel for this store has its event table's name.
pub(crate) const NOTIFY: &str =
    "SELECT pg_notify('discovery_google_shopping_sync_job_events', $1)";

static KEPT: OnceLock<Settings> = OnceLock::new();

/// Keeps the settings both jobs run with. The host calls it once, before the first pass;
/// false when it has.
pub fn keep(settings: Settings) -> bool {
    KEPT.set(settings).is_ok()
}

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: "discovery",
        // Both reads end before the pass has used half its time, so what they find is queued.
        statement_seconds: NonZeroU32::new(10).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    }
}

/// One leased pass of `discovery.google-shopping-maintenance`: a sync of the rows Google
/// still has and should not, then of those it will soon forget. It acted when it queued one.
pub async fn run_maintenance(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    let job = Maintenance(KEPT.get().ok_or(Error::Session)?);
    run_job_fenced(&job, interval_ms, target, control, owner).await
}

/// One leased pass of `discovery.google-shopping-diagnostics`: a question about every row
/// Google was sent. It acted when it queued one.
pub async fn run_diagnostics(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    let job = Diagnostics(KEPT.get().ok_or(Error::Session)?);
    run_job_fenced(&job, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct Maintenance(&'static Settings);
impl Job for Maintenance {
    const SCHEDULE: Schedule = schedule("discovery.google-shopping-maintenance");
    type Item = Queued;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Queued>, Error> {
        let limit = self.0.maintenance_batch;
        let cleanup = listings(handler, STALE, None, limit).await?;
        let left = limit - i64::try_from(cleanup.len()).map_err(|_| Error::State)?;
        let refresh = if left > 0 {
            let cutoff = SystemTime::now().checked_sub(self.0.refresh_window);
            listings(handler, AGING, Some(cutoff.ok_or(Error::State)?), left).await?
        } else {
            Vec::new()
        };
        Ok(Vec::from_iter(maintenance(
            self.0.mode,
            &cleanup,
            &refresh,
        )))
    }

    async fn run(&self, handler: &mut Handler<'_>, job: &Queued) -> Result<bool, Error> {
        enqueue(handler, job).await
    }
}

/// Public so the host's registry reads its schedule.
pub struct Diagnostics(&'static Settings);
impl Job for Diagnostics {
    const SCHEDULE: Schedule = schedule("discovery.google-shopping-diagnostics");
    type Item = Queued;

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<Queued>, Error> {
        let count = handler.prepare(SUBMITTED).await?;
        let rows = handler.query(&count, &[]).await?;
        let rows: i32 = rows
            .first()
            .and_then(|row| row.try_get(0).ok())
            .ok_or(Error::State)?;
        let rows = usize::try_from(rows).map_err(|_| Error::State)?;
        let Settings {
            mode,
            diagnostics_batch,
            ..
        } = *self.0;
        Ok(Vec::from_iter(diagnostics(mode, diagnostics_batch, rows)))
    }

    async fn run(&self, handler: &mut Handler<'_>, job: &Queued) -> Result<bool, Error> {
        enqueue(handler, job).await
    }
}

async fn listings(
    handler: &Handler<'_>,
    sql: &'static str,
    cutoff: Option<SystemTime>,
    limit: i64,
) -> Result<Vec<String>, Error> {
    let read = handler.prepare(sql).await?;
    let rows = match &cutoff {
        Some(cutoff) => handler.query(&read, &[cutoff, &limit]).await?,
        None => handler.query(&read, &[&limit]).await?,
    };
    rows.iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect()
}

/// The durable job store's `enqueue`: the job, its first event and the notification its
/// readers wait for, together.
async fn enqueue(handler: &mut Handler<'_>, job: &Queued) -> Result<bool, Error> {
    let insert = handler.prepare(JOB).await?;
    let rows = handler
        .query(
            &insert,
            &[&job.kind, &job.payload, &job.progress(), &context()],
        )
        .await?;
    let stored = rows.first().ok_or(Error::State)?;
    let id: String = stored.try_get(0).map_err(|_| Error::State)?;
    let time = |at: usize| {
        let time = stored.try_get(at).ok().and_then(iso_millis);
        time.ok_or(Error::State)
    };
    let event = handler.prepare(JOB_EVENT).await?;
    let snapshot = job.snapshot(&id, &time(1)?, &time(2)?);
    handler.execute(&event, &[&id, &snapshot]).await?;
    let notify = handler.prepare(NOTIFY).await?;
    let now = iso_millis(SystemTime::now().into()).ok_or(Error::State)?;
    let signal = notification(&id, &now).to_string();
    handler.query(&notify, &[&signal]).await?;
    Ok(true)
}
