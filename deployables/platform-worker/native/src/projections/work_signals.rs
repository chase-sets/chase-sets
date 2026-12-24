//! What the projection wake scheduler leaves behind in the control plane: overdue
//! wake intents, checkpoint readiness and waiters. This is the worker's
//! `work-signals.cleanup` runner, whose statements are those of
//! `cleanupExpiredWorkSignals` in platform-runtime/work-signal-store.ts.
//! native-work-signal-cleanup.test.ts holds them and their limits to it.
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    job::Schedule,
    sweeps::{CONTROL, Done},
    tasks::{Outcome, Task, change_due, millis_ago, run_tasks_fenced},
};
use std::{num::NonZeroU32, time::Duration};

pub struct WorkSignals;

impl WorkSignals {
    /// All it works on is the control plane, so nothing opens its target. A
    /// statement may wait a second for each transaction it ends.
    pub const SCHEDULE: Schedule = Schedule {
        name: "work-signals.cleanup",
        target: "catalog",
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(10).unwrap(),
        pass_timeout: Duration::from_secs(40),
    };
}

/// How many rows one statement expires or deletes.
const LIMIT: i64 = 500;
/// How long a transaction must have sat idle on a row before it is ended.
const ORPHAN_AGE_MS: i64 = 60_000;
/// How many of them one pass ends, and how long it waits for each.
const ORPHANS: i64 = 10;
const TERMINATION_MS: i64 = 1_000;

/// Ends the transactions of this role that have sat idle on an expired intent's
/// row for too long: how many intents that frees, and how many it ended.
const RECLAIM: &str = "WITH orphan_locks AS MATERIALIZED (
  SELECT wake.wake_intent_id, activity.pid
  FROM platform_projection_wake_intents wake
  JOIN pg_stat_activity activity
    ON activity.datid = (SELECT oid FROM pg_database WHERE datname = current_database())
   AND activity.backend_xid = wake.xmax
  WHERE wake.state IN ('queued', 'claimed', 'failed')
    AND wake.expires_at <= $1::timestamptz
    AND (wake.state <> 'claimed' OR wake.claimed_until <= $1::timestamptz)
    AND wake.xmax::text <> '0'
    AND activity.pid <> pg_backend_pid()
    AND activity.usename = current_user
    AND activity.state = 'idle in transaction'
    AND activity.xact_start <= $2::timestamptz
    AND activity.state_change <= $2::timestamptz
),
orphan_lockers AS MATERIALIZED (
  SELECT DISTINCT pid
  FROM orphan_locks
  ORDER BY pid
  LIMIT $3
),
terminated AS MATERIALIZED (
  SELECT
    pid,
    pg_terminate_backend(pid, $4::bigint) AS terminated
  FROM orphan_lockers
)
SELECT
  COUNT(DISTINCT orphan_locks.wake_intent_id)
    FILTER (WHERE terminated.terminated)::integer AS reclaimed_intent_count,
  COUNT(DISTINCT terminated.pid)
    FILTER (WHERE terminated.terminated)::integer AS terminated_transaction_count
FROM terminated
JOIN orphan_locks USING (pid)";

/// Expires the overdue intents nothing holds.
const EXPIRE: &str = "WITH expired AS (
  SELECT wake_intent_id
  FROM platform_projection_wake_intents
  WHERE state IN ('queued', 'claimed', 'failed')
    AND expires_at <= $1::timestamptz
    AND (state <> 'claimed' OR claimed_until <= $1::timestamptz)
  ORDER BY expires_at
  LIMIT $2
  FOR UPDATE SKIP LOCKED
)
UPDATE platform_projection_wake_intents wake
SET
  state = 'expired',
  claim_owner_id = NULL,
  claimed_until = NULL,
  claimed_required_position = NULL,
  claimed_required_cursor = NULL,
  updated_at = now()
FROM expired
WHERE wake.wake_intent_id = expired.wake_intent_id";

/// The overdue intents whose rows another transaction still holds.
const PINNED: &str = "SELECT COUNT(DISTINCT wake.wake_intent_id)::integer AS pinned_count
FROM platform_projection_wake_intents wake
JOIN pg_stat_activity activity
  ON activity.datid = (SELECT oid FROM pg_database WHERE datname = current_database())
 AND activity.backend_xid = wake.xmax
WHERE wake.state IN ('queued', 'claimed', 'failed')
  AND wake.expires_at <= $1::timestamptz
  AND (wake.state <> 'claimed' OR wake.claimed_until <= $1::timestamptz)
  AND wake.xmax::text <> '0'";

/// Deletes the intents that are done with.
const PRUNE: &str = "WITH doomed AS (
  SELECT ctid
  FROM platform_projection_wake_intents
  WHERE state IN ('completed', 'expired')
    AND expires_at <= $1::timestamptz
  ORDER BY expires_at
  LIMIT $2
)
DELETE FROM platform_projection_wake_intents wake
USING doomed
WHERE wake.ctid = doomed.ctid";

/// Deletes the checkpoint readiness whose time has passed.
const READINESS: &str = "WITH doomed AS (
  SELECT ctid
  FROM platform_projection_checkpoint_readiness
  WHERE expires_at <= $1::timestamptz
  ORDER BY expires_at
  LIMIT $2
)
DELETE FROM platform_projection_checkpoint_readiness readiness
USING doomed
WHERE readiness.ctid = doomed.ctid";

/// Deletes the checkpoint waiters that are satisfied or whose time has passed.
const WAITERS: &str = "WITH doomed AS (
  SELECT ctid
  FROM platform_projection_checkpoint_waiters
  WHERE expires_at <= $1::timestamptz
    OR satisfied_at <= $1::timestamptz
  ORDER BY expires_at
  LIMIT $2
)
DELETE FROM platform_projection_checkpoint_waiters waiters
USING doomed
WHERE waiters.ctid = doomed.ctid";

/// What the session last read of the server's activity is kept until its
/// transaction ends, so a count after the first would not see who has gone.
const FORGET_ACTIVITY: &str = "SELECT pg_stat_clear_snapshot()";

/// Another transaction holds rows this pass had to leave.
const PINNED_ROWS: &str = "pinned";
/// A statement reached its limit, so more may be waiting.
const FULL: &str = "batch-full";

/// What a task did in `batches`, and whether it met pinned rows. Those may need an
/// operator, so they are named before a full batch.
fn outcome(pinned: bool, batches: &[u64]) -> Outcome {
    let full = batches
        .iter()
        .any(|rows| i64::try_from(*rows).is_ok_and(|rows| rows >= LIMIT));
    Outcome {
        changed: batches.iter().sum(),
        withheld: match (pinned, full) {
            (true, _) => Some(PINNED_ROWS),
            (_, true) => Some(FULL),
            _ => None,
        },
    }
}

/// Expires and deletes in one transaction, in the incumbent's order, so an
/// intent that has just expired goes in the same pass.
async fn wake_intents(handler: &Handler<'_>) -> Result<Outcome, Error> {
    let before = millis_ago(0)?;
    let orphaned = millis_ago(ORPHAN_AGE_MS)?;
    let reclaim = handler.prepare(RECLAIM).await?;
    handler
        .execute(&reclaim, &[&before, &orphaned, &ORPHANS, &TERMINATION_MS])
        .await?;
    let expired = change_due(handler, EXPIRE, &before, LIMIT).await?;
    let forget = handler.prepare(FORGET_ACTIVITY).await?;
    handler.execute(&forget, &[]).await?;
    let count = handler.prepare(PINNED).await?;
    let pinned = handler.query(&count, &[&before]).await?;
    let pinned: i32 = pinned
        .first()
        .and_then(|row| row.try_get(0).ok())
        .ok_or(Error::State)?;
    let pruned = change_due(handler, PRUNE, &before, LIMIT).await?;
    Ok(outcome(pinned > 0, &[expired, pruned]))
}

async fn expired(handler: &Handler<'_>, sql: &'static str) -> Result<Outcome, Error> {
    let deleted = change_due(handler, sql, &millis_ago(0)?, LIMIT).await?;
    Ok(outcome(false, &[deleted]))
}

/// Independent of each other, so which one a pass starts with changes nothing.
pub const TASKS: [Task; 3] = [
    Task {
        context: CONTROL,
        name: "wake-intents",
        run: |handler| Box::pin(wake_intents(handler)),
    },
    Task {
        context: CONTROL,
        name: "checkpoint-readiness",
        run: |handler| Box::pin(expired(handler, READINESS)),
    },
    Task {
        context: CONTROL,
        name: "checkpoint-waiters",
        run: |handler| Box::pin(expired(handler, WAITERS)),
    },
];

pub async fn run_work_signals(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let schedule = WorkSignals::SCHEDULE;
    run_tasks_fenced(&schedule, &TASKS, interval_ms, target, control, owner).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pinned_rows_are_named_before_a_full_batch() {
        let withheld = |pinned, batches: &[u64]| outcome(pinned, batches).withheld;
        assert_eq!(withheld(false, &[499, 0]), None);
        assert_eq!(withheld(false, &[0, 500]), Some(FULL));
        assert_eq!(withheld(true, &[0]), Some(PINNED_ROWS));
        assert_eq!(withheld(true, &[500]), Some(PINNED_ROWS));
        assert_eq!(outcome(true, &[2, 3]).changed, 5);
    }
}
