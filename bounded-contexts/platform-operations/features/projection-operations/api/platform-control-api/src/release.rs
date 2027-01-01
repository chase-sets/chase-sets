//! What a release does to the operations and the workers of the one before, while no worker runs.

use crate::operations::{COLUMNS, tell, told};
use chase_sets_event_store::{DbError, Session, Type, column};

/// How many are taken up in one transaction.
const MOST: usize = 100;

/// `reapStaleProjectionOperations`: work whose worker is gone waits again, a little longer after each time, and
/// work that was to be cancelled is. Claims without an end count as lost after ten minutes.
pub(crate) const REQUEUE: &str = "WITH stale AS (SELECT operation_id FROM platform_projection_operations \
        WHERE state IN ('running', 'cancel_requested') AND (claimed_until <= now() \
            OR (claimed_until IS NULL AND COALESCE(started_at, updated_at) <= now() - interval '600000 milliseconds')) \
        ORDER BY requested_at LIMIT 100 FOR UPDATE SKIP LOCKED) \
    UPDATE platform_projection_operations AS operation \
    SET state = CASE WHEN operation.state = 'cancel_requested' THEN 'cancelled' ELSE 'queued' END, \
        claim_owner_id = NULL, claimed_until = NULL, attempt_count = operation.attempt_count + 1, \
        next_eligible_at = now() + (LEAST(600000::numeric, \
            30000::numeric * power(2::numeric, LEAST(GREATEST(operation.attempt_count, 0), 10)))::integer::text \
            || ' milliseconds')::interval, \
        error = COALESCE(operation.error, jsonb_build_object('message', \
            'Projection operation claim was lost without a terminal write.')) \
            || jsonb_build_object('code', 'stale_claim_reaped'), \
        completed_at = CASE WHEN operation.state = 'cancel_requested' THEN COALESCE(operation.completed_at, now()) \
            ELSE operation.completed_at END, \
        updated_at = now() \
    FROM stale WHERE operation.operation_id = stale.operation_id RETURNING ";

const WORKERS_GONE: &str = "INSERT INTO platform_worker_quiesces (worker_kind, quiesced_at) VALUES ($1, now()) \
    ON CONFLICT (worker_kind) DO UPDATE SET quiesced_at = EXCLUDED.quiesced_at";

/// How many operations wait again or are cancelled. Each is told to whoever follows it, in the same transaction.
pub async fn requeue_lost(db: &mut Session) -> Result<usize, DbError> {
    let columns = COLUMNS.split(", ").map(|name| format!("operation.{name}"));
    let statement = format!("{REQUEUE}{}", columns.collect::<Vec<_>>().join(", "));
    let mut all = 0;
    loop {
        db.begin().await?;
        let rows = db.query(&statement, &[]).await?;
        for row in &rows {
            let id: String = column(row, 0)?;
            tell(db, &id, &told(row)?).await?;
        }
        db.commit().await?;
        all += rows.len();
        if rows.len() < MOST {
            return Ok(all);
        }
    }
}

/// `recordWorkerQuiesce`: no worker of this kind runs now, so all that started before have ended.
pub async fn workers_gone(db: &mut Session, kind: &str) -> Result<(), DbError> {
    db.execute(WORKERS_GONE, &[(&kind, Type::TEXT)])
        .await
        .map(drop)
}
