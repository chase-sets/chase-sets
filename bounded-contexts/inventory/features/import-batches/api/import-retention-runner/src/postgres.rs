use crate::Handoff;
use chase_sets_projection_runner::{
    postgres::{
        Error, Handler,
        tasks::{
            Outcome, TERMINAL_JOB_HOURS, TERMINAL_JOB_LIMIT, Task, hours_ago, prune_terminal_jobs,
        },
    },
    prune_terminal_jobs_sql,
};
use chrono::{DateTime, Utc};
use std::time::{Duration, Instant};

/// How long a staged input, or an export with parts missing, may be resumed. The
/// scan of handoffs starts this much before the commit jobs' window.
pub(crate) const RESUME_HOURS: i64 = 24;

pub(crate) const COMMIT_JOB_KIND: &str = "commit";
/// The kinds of job the store never prunes: each has its own cleanup.
pub(crate) const EXEMPT_JOB_KINDS: [&str; 5] = [
    "inventory-import-product-resolution-maintenance",
    "create",
    "create-snapshot-v1",
    "create-connector-shadow-v1",
    COMMIT_JOB_KIND,
];

pub(crate) const PAGE_ROWS: i64 = 500;
pub(crate) const PAGES: usize = 50;
/// How long the scan starts pages for. The incumbent has the pages alone.
const SCAN: Duration = Duration::from_secs(4);
/// How long `pruneLedgers` starts another round for.
const LEDGERS: Duration = Duration::from_secs(1);
pub(crate) const EXPORTS_AT_ONCE: u64 = 8;
pub(crate) const REVISIONS_AT_ONCE: u64 = 5000;
pub(crate) const SHADOWS_AT_ONCE: i64 = 500;

const JOBS: &str = prune_terminal_jobs_sql!("inventory_import_batch_jobs");

/// The scan's window and the outbox's first write (`scanInventoryDraftListingHandoffs`).
pub(crate) const HEAD: &str = "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS scan_until,
            (SELECT to_char(outbox.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"')
             FROM inventory_import_draft_listing_outbox AS outbox
             ORDER BY outbox.created_at ASC, outbox.message_id ASC
             LIMIT 1) AS lineage_started_at";

/// One page of the scan.
pub(crate) const PAGE: &str = "SELECT import_row.row_id,
              import_row.batch_id,
              import_row.status AS row_status,
              import_row.committed_listing_id IS NOT NULL AS has_listing,
              CASE WHEN $3::timestamptz IS NULL THEN false
                   ELSE import_row.committed_at >= $3::timestamptz END AS after_lineage,
              outbox.state AS outbox_state,
              COALESCE(
  outbox.state = 'accepted'
  AND outbox.accepted_at IS NOT NULL
  AND outbox.receipt->>'messageId' = outbox.message_id
  AND outbox.receipt->>'importBatchId' = outbox.import_batch_id,
  false) AS acknowledged,
              outbox.claimed_until <= now() AS claim_expired,
              to_char(import_row.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS cursor_created_at
       FROM inventory_import_batch_rows AS import_row
       LEFT JOIN inventory_import_draft_listing_outbox AS outbox
         ON outbox.message_id = import_row.row_id
        AND outbox.import_batch_id = import_row.batch_id
       WHERE import_row.created_at >= $1::timestamptz
         AND import_row.created_at <= $2::timestamptz
         AND (import_row.created_at, import_row.row_id) > ($4::timestamptz, $5::text)
       ORDER BY import_row.created_at ASC, import_row.row_id ASC
       LIMIT $6";

/// `pruneAcknowledgedImportCommitJobs`.
pub(crate) const COMMIT_JOBS: &str = "WITH expired AS (
       SELECT job.job_id
       FROM inventory_import_batch_jobs AS job
       WHERE job.job_kind = $3
         AND job.status IN ('completed', 'failed')
         AND job.completed_at < $1::timestamptz
         AND job.payload->>'batchId' IS NOT NULL
         AND NOT EXISTS (
           SELECT 1
           FROM inventory_import_draft_listing_outbox AS outbox
           LEFT JOIN inventory_import_batch_rows AS import_row
             ON import_row.row_id = outbox.message_id
            AND import_row.batch_id = outbox.import_batch_id
           WHERE outbox.import_batch_id = job.payload->>'batchId'
             AND NOT COALESCE(
               COALESCE(
  outbox.state = 'accepted'
  AND outbox.accepted_at IS NOT NULL
  AND outbox.receipt->>'messageId' = outbox.message_id
  AND outbox.receipt->>'importBatchId' = outbox.import_batch_id,
  false)
               AND import_row.status = 'committed'
               AND import_row.committed_listing_id IS NOT NULL,
               false)
         )
         AND NOT EXISTS (
           SELECT 1
           FROM inventory_import_batch_rows AS import_row
           LEFT JOIN inventory_import_draft_listing_outbox AS outbox
             ON outbox.message_id = import_row.row_id
            AND outbox.import_batch_id = import_row.batch_id
           WHERE import_row.batch_id = job.payload->>'batchId'
             AND import_row.status = 'committed'
             AND import_row.committed_listing_id IS NOT NULL
             AND outbox.message_id IS NULL
             AND $4::timestamptz IS NOT NULL
             AND (import_row.committed_at IS NULL OR import_row.committed_at >= $4::timestamptz)
         )
       ORDER BY job.completed_at ASC, job.job_id ASC
       LIMIT $2
       FOR UPDATE OF job SKIP LOCKED
     )
     DELETE FROM inventory_import_batch_jobs AS job
     USING expired
     WHERE job.job_id = expired.job_id
     RETURNING job.job_id";

/// The staged inputs whose resume window has passed, with the audit row each leaves.
pub(crate) const STAGED_INPUTS: &str = "WITH expired AS MATERIALIZED (
           SELECT input.input_id, input.snapshot_version, input.snapshot_hash
           FROM inventory_import_batch_job_inputs AS input
           WHERE input.created_at < $1::timestamptz
             AND input.snapshot_version = 1
             AND NOT EXISTS (
               SELECT 1
               FROM inventory_import_batch_jobs AS job
               WHERE job.status IN ('queued', 'running')
                 AND (job.payload #>> '{create,inputId}' = input.input_id OR EXISTS (
                   SELECT 1 FROM inventory_import_batch_jobs AS creator
                   WHERE creator.payload #>> '{create,inputId}' = input.input_id
                     AND creator.payload->>'accountId' = job.payload->>'accountId'
                     AND creator.payload->>'batchId' = job.payload->>'batchId'
                 ))
             )
           ORDER BY input.created_at ASC, input.input_id ASC
           LIMIT $2
           FOR UPDATE OF input SKIP LOCKED
         ), expired_batches AS (
           UPDATE inventory_import_batches AS batch SET status = 'expired', updated_at = now()
           FROM inventory_import_batch_jobs AS job, expired
           WHERE job.payload #>> '{create,inputId}' = expired.input_id
             AND batch.batch_id = job.payload->>'batchId' AND batch.account_id = job.payload->>'accountId'
             AND batch.committed_count = 0 AND batch.status <> 'committed'
           RETURNING batch.batch_id
         ), audit AS (
           INSERT INTO inventory_import_source_cleanup (input_id, snapshot_version, snapshot_hash, reason, deleted_at)
           SELECT input_id, snapshot_version, snapshot_hash, 'precommit-resume-window-expired', now() FROM expired
           ON CONFLICT (input_id) DO NOTHING RETURNING input_id
         )
         DELETE FROM inventory_import_batch_job_inputs AS input
         USING expired, audit
         WHERE input.input_id = expired.input_id AND audit.input_id = input.input_id
           AND input.snapshot_version = expired.snapshot_version AND input.snapshot_hash = expired.snapshot_hash";

/// The exports `pruneLedgers` deletes at a time.
pub(crate) const EXPORTS: &str = "WITH expired AS (
    SELECT account_id,run_id FROM inventory_switch_runs r WHERE
      (r.received<r.parts AND r.touched_at<$2) OR
      (r.received=r.parts AND r.touched_at<$1 AND EXISTS (
        SELECT 1 FROM inventory_switch_runs newer WHERE newer.account_id=r.account_id
        AND newer.received=newer.parts AND (newer.touched_at,newer.run_id)>(r.touched_at,r.run_id)))
    ORDER BY touched_at LIMIT 8 FOR UPDATE SKIP LOCKED
  ) DELETE FROM inventory_switch_runs USING expired
    WHERE inventory_switch_runs.account_id=expired.account_id AND inventory_switch_runs.run_id=expired.run_id";

/// The facts no export holds any longer.
pub(crate) const REVISIONS: &str = "WITH orphan AS (
    SELECT account_id,source,kind,record_id,revision FROM inventory_switch_revisions r
    WHERE NOT EXISTS (SELECT 1 FROM inventory_switch_members m
      WHERE (m.account_id,m.source,m.kind,m.record_id,m.revision)=(r.account_id,r.source,r.kind,r.record_id,r.revision))
    LIMIT 5000 FOR UPDATE SKIP LOCKED
  ) DELETE FROM inventory_switch_revisions r USING orphan o
  WHERE (r.account_id,r.source,r.kind,r.record_id,r.revision)=(o.account_id,o.source,o.kind,o.record_id,o.revision)";

/// `endReplacedConnectorShadowChecks`.
pub const REPLACED: &str = "WITH replaced AS MATERIALIZED (
       SELECT job.job_id
       FROM inventory_import_batch_jobs AS job
       JOIN inventory_import_connector_shadows AS shadow
         ON shadow.job_id = job.job_id AND shadow.account_id = job.payload->>'accountId'
       WHERE ($1::text IS NULL OR (shadow.account_id = $1 AND shadow.connection_id = $2))
         AND job.status IN ('queued', 'running')
         AND EXISTS (
           SELECT 1 FROM inventory_import_connector_shadows AS newer
           WHERE newer.account_id = shadow.account_id AND newer.connection_id = shadow.connection_id
             AND newer.export_sequence > shadow.export_sequence)
       ORDER BY job.job_id ASC
       FOR NO KEY UPDATE OF job
     )
     UPDATE inventory_import_batch_jobs AS job
     SET status = 'failed', error_message = 'import_check_replaced_by_newer_export',
         claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now()
     FROM replaced WHERE job.job_id = replaced.job_id";

/// `removeSupersededConnectorShadows`.
pub const SHADOWS: &str = "WITH candidates AS MATERIALIZED (
       SELECT shadow.batch_id, shadow.account_id, shadow.job_id, shadow.input_id, shadow.superseded_at
       FROM inventory_import_connector_shadows AS shadow
       WHERE ($1::text IS NULL OR (shadow.account_id = $1 AND shadow.connection_id = $2))
         AND shadow.superseded_at IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM inventory_import_batch_jobs AS job
           WHERE job.payload->>'batchId' = shadow.batch_id AND job.payload->>'accountId' = shadow.account_id
             AND (job.status IN ('queued', 'running')
               OR (job.status = 'failed' AND job.completed_at > now() - interval '5 minutes')))
       ORDER BY shadow.superseded_at ASC, shadow.batch_id ASC
       LIMIT $3
     ), staged AS MATERIALIZED (
       SELECT input.input_id, input.account_id, input.snapshot_version, input.snapshot_hash
       FROM inventory_import_batch_job_inputs AS input JOIN candidates
         ON input.input_id = candidates.input_id AND input.account_id = candidates.account_id
       ORDER BY input.created_at ASC, input.input_id ASC
       FOR UPDATE OF input SKIP LOCKED
     ), doomed AS MATERIALIZED (
       SELECT candidates.batch_id, candidates.account_id, candidates.job_id, candidates.input_id
       FROM inventory_import_connector_shadows AS shadow JOIN candidates ON shadow.batch_id = candidates.batch_id
       WHERE shadow.superseded_at IS NOT NULL
         AND (EXISTS (SELECT 1 FROM staged WHERE staged.input_id = candidates.input_id)
           OR NOT EXISTS (
             SELECT 1 FROM inventory_import_batch_job_inputs AS kept_input
             WHERE kept_input.input_id = candidates.input_id))
       ORDER BY candidates.superseded_at ASC, candidates.batch_id ASC
       FOR UPDATE OF shadow SKIP LOCKED
     ), audit AS (
       INSERT INTO inventory_import_source_cleanup (input_id, snapshot_version, snapshot_hash, reason, deleted_at)
       SELECT staged.input_id, staged.snapshot_version, staged.snapshot_hash, 'connector-shadow-superseded', now()
       FROM staged JOIN doomed ON staged.input_id = doomed.input_id AND staged.account_id = doomed.account_id
       WHERE staged.snapshot_version IS NOT NULL AND staged.snapshot_hash IS NOT NULL
       ON CONFLICT (input_id) DO NOTHING
       RETURNING input_id
     ), inputs AS (
       DELETE FROM inventory_import_batch_job_inputs AS input USING doomed, audit
       WHERE input.input_id = doomed.input_id AND input.account_id = doomed.account_id
         AND audit.input_id = input.input_id
       RETURNING input.input_id
     ), jobs AS (
       DELETE FROM inventory_import_batch_jobs AS job USING doomed
       WHERE job.job_id = doomed.job_id AND job.payload->>'accountId' = doomed.account_id RETURNING job.job_id
     ), batches AS (
       DELETE FROM inventory_import_batches AS batch USING doomed
       WHERE batch.batch_id = doomed.batch_id AND batch.account_id = doomed.account_id AND batch.committed_count = 0
       RETURNING batch.batch_id
     )
     DELETE FROM inventory_import_connector_shadows AS shadow USING doomed
     WHERE shadow.batch_id = doomed.batch_id
       AND (shadow.batch_id IN (SELECT batch_id FROM batches)
         OR NOT EXISTS (SELECT 1 FROM inventory_import_batches AS kept WHERE kept.batch_id = shadow.batch_id))";

/// Inventory's part of the job. No task needs another's result.
pub const TASKS: [Task; 5] = [
    Task {
        context: "inventory",
        name: "import-batch-jobs",
        run: |handler| Box::pin(prune_terminal_jobs(handler, JOBS, &EXEMPT_JOB_KINDS)),
    },
    Task {
        context: "inventory",
        name: "import-commit-jobs",
        run: |handler| Box::pin(commit_jobs(handler)),
    },
    Task {
        context: "inventory",
        name: "import-staged-inputs",
        run: |handler| Box::pin(staged_inputs(handler)),
    },
    Task {
        context: "inventory",
        name: "import-ledgers",
        run: |handler| Box::pin(ledgers(handler)),
    },
    Task {
        context: "inventory",
        name: "import-connector-shadows",
        run: |handler| Box::pin(connector_shadows(handler)),
    },
];

/// What the scan found of the handoffs in its window.
struct Scan {
    lineage: Option<DateTime<Utc>>,
    held: bool,
    /// Whether it read its whole window, or stopped at a row that holds.
    complete: bool,
}

/// One column of a row, in the type its place asks for.
macro_rules! column {
    ($row:expr, $index:literal) => {
        $row.try_get($index).map_err(|_| Error::State)?
    };
}

/// An instant as the scan's own statements write it.
fn instant(text: &str) -> Result<DateTime<Utc>, Error> {
    DateTime::parse_from_rfc3339(text)
        .map(|at| at.to_utc())
        .map_err(|_| Error::State)
}

/// Deletes acknowledged commit jobs, unless a handoff in the window holds them
/// all. A scan that did not finish holds none of them: the statement checks each
/// job's own batch.
async fn commit_jobs(handler: &Handler<'_>) -> Result<Outcome, Error> {
    let scan = scan(handler).await?;
    if scan.held {
        return Ok(Outcome {
            changed: 0,
            withheld: Some("held"),
        });
    }
    let completed_before = hours_ago(TERMINAL_JOB_HOURS)?;
    let statement = handler.prepare(COMMIT_JOBS).await?;
    let changed = handler
        .execute(
            &statement,
            &[
                &completed_before,
                &TERMINAL_JOB_LIMIT,
                &COMMIT_JOB_KIND,
                &scan.lineage,
            ],
        )
        .await?;
    Ok(Outcome {
        changed,
        withheld: (!scan.complete).then_some("scan-unfinished"),
    })
}

async fn scan(handler: &Handler<'_>) -> Result<Scan, Error> {
    let started = Instant::now();
    let since = hours_ago(TERMINAL_JOB_HOURS + RESUME_HOURS)?;
    let head = handler.prepare(HEAD).await?;
    let window = handler.query(&head, &[]).await?;
    let window = window.first().ok_or(Error::State)?;
    let until = instant(column!(window, 0))?;
    let lineage: Option<&str> = column!(window, 1);
    let lineage = lineage.map(instant).transpose()?;
    let found = |held, complete| Scan {
        lineage,
        held,
        complete,
    };
    let page = handler.prepare(PAGE).await?;
    let (mut created_at, mut row_id) = (since, String::new());
    for _ in 0..PAGES {
        if started.elapsed() >= SCAN {
            break;
        }
        // One more row than a page tells whether another follows.
        let rows = handler
            .query(
                &page,
                &[
                    &since,
                    &until,
                    &lineage,
                    &created_at,
                    &row_id,
                    &(PAGE_ROWS + 1),
                ],
            )
            .await?;
        let read = rows.len().min(PAGE_ROWS as usize);
        for row in &rows[..read] {
            let handoff = Handoff {
                row_status: column!(row, 2),
                has_listing: column!(row, 3),
                after_lineage: column!(row, 4),
                outbox_state: column!(row, 5),
                acknowledged: column!(row, 6),
                claim_expired: column!(row, 7),
            };
            if handoff.holds_commit_jobs() {
                return Ok(found(true, true));
            }
        }
        if rows.len() == read {
            return Ok(found(false, true));
        }
        let last = &rows[read - 1];
        created_at = instant(column!(last, 8))?;
        row_id = column!(last, 0);
    }
    Ok(found(false, false))
}

async fn staged_inputs(handler: &Handler<'_>) -> Result<Outcome, Error> {
    let created_before = hours_ago(RESUME_HOURS)?;
    let statement = handler.prepare(STAGED_INPUTS).await?;
    let deleted = handler
        .execute(&statement, &[&created_before, &TERMINAL_JOB_LIMIT])
        .await?;
    Ok(deleted.into())
}

/// `pruneLedgers`: rounds of both statements until one finds less than it may
/// take, or a second has passed.
async fn ledgers(handler: &Handler<'_>) -> Result<Outcome, Error> {
    let started = Instant::now();
    let completed_before = hours_ago(TERMINAL_JOB_HOURS)?;
    let abandoned_before = hours_ago(RESUME_HOURS)?;
    let exports = handler.prepare(EXPORTS).await?;
    let revisions = handler.prepare(REVISIONS).await?;
    let mut deleted = 0;
    loop {
        let expired = handler
            .execute(&exports, &[&completed_before, &abandoned_before])
            .await?;
        let orphaned = handler.execute(&revisions, &[]).await?;
        deleted += expired + orphaned;
        let rest = expired >= EXPORTS_AT_ONCE || orphaned >= REVISIONS_AT_ONCE;
        if !rest || started.elapsed() >= LEDGERS {
            return Ok(deleted.into());
        }
    }
}

/// Of every connection, as the periodic pass has it: ends the checks a newer export
/// replaced, then deletes those that are over.
async fn connector_shadows(handler: &Handler<'_>) -> Result<Outcome, Error> {
    let every: Option<&str> = None;
    let statement = handler.prepare(REPLACED).await?;
    handler.execute(&statement, &[&every, &every]).await?;
    let statement = handler.prepare(SHADOWS).await?;
    let deleted = handler
        .execute(&statement, &[&every, &every, &SHADOWS_AT_ONCE])
        .await?;
    Ok(deleted.into())
}
