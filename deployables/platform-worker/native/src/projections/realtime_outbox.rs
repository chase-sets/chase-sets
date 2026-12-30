//! What each context's realtime outbox no longer keeps: the patches whose day has
//! passed, with their topics and topic heads. The platform API's own processes do
//! this on a timer (`createRealtimeRetentionSweeper` of platform-runtime/realtime.ts),
//! so no TypeScript runner of the worker has these names. Both may run at once: they
//! take the same advisory lock, and whoever does not get it deletes nothing.
//! native-realtime-outbox-cleanup.test.ts holds the lock and the tables to the store's.
use chase_sets_projection_runner::postgres::{
    Endpoint, Error, Handler,
    job::{JobPass, Schedule},
    steps::{Steps, run_steps_fenced},
    sweeps::Done,
};
use std::{num::NonZeroU32, time::Duration};

/// `RETENTION_SWEEP_ADVISORY_LOCK_KEY` of `realtime-outbox-store.ts`.
const TURN: i64 = 8_873_012_201;
/// How many patches one transaction deletes.
const LIMIT: i64 = 2_000;
/// No further transaction starts once a pass has used this. The rest wait for the next.
const WORKS_FOR: Duration = Duration::from_secs(10);

/// `pruneExpiredRealtimePatchesWithAdvisoryLock`, the oldest first and no more than
/// `LIMIT`. A reader whose cursor lies before what was deleted is told to read again,
/// so the highest id is stored in the same statement.
///
/// It waits for no other transaction. A projection that stores a patch holds the patch
/// and its topics' heads until it commits, and may still need a head that is deleted
/// here with an old patch. So a patch is left for the next pass if it, or a head that
/// is deleted with it, is held.
const PRUNE: &str = "WITH turn AS MATERIALIZED (
  SELECT pg_try_advisory_xact_lock($1) AS taken
),
due AS MATERIALIZED (
  SELECT outbox_id
  FROM realtime_projection_outbox
  WHERE expires_at <= now()
    AND (SELECT taken FROM turn)
  ORDER BY expires_at
  LIMIT $2
  FOR UPDATE SKIP LOCKED
),
free AS MATERIALIZED (
  SELECT topic
  FROM realtime_projection_topic_heads
  WHERE outbox_id IN (SELECT outbox_id FROM due)
  FOR UPDATE SKIP LOCKED
),
held AS MATERIALIZED (
  SELECT outbox_id
  FROM realtime_projection_topic_heads
  WHERE outbox_id IN (SELECT outbox_id FROM due)
    AND topic NOT IN (SELECT topic FROM free)
),
deleted AS (
  DELETE FROM realtime_projection_outbox
  WHERE outbox_id IN (SELECT outbox_id FROM due)
    AND outbox_id NOT IN (SELECT outbox_id FROM held)
  RETURNING outbox_id
),
watermark AS (
  INSERT INTO realtime_projection_outbox_retention (singleton, pruned_through_outbox_id, updated_at)
  SELECT true, MAX(outbox_id), now()
  FROM deleted
  HAVING MAX(outbox_id) IS NOT NULL
  ON CONFLICT (singleton) DO UPDATE SET
    pruned_through_outbox_id = GREATEST(
      realtime_projection_outbox_retention.pruned_through_outbox_id,
      EXCLUDED.pruned_through_outbox_id
    ),
    updated_at = EXCLUDED.updated_at
)
SELECT COUNT(*) FROM deleted";

async fn prune(handler: &mut Handler<'_>) -> Result<i64, Error> {
    let statement = handler.prepare(PRUNE).await?;
    let rows = handler.query(&statement, &[&TURN, &LIMIT]).await?;
    rows.first()
        .and_then(|row| row.try_get(0).ok())
        .ok_or(Error::State)
}
macro_rules! cleanups {
    ($($job:ident, $run:ident => $context:literal;)*) => {
        $(
            pub struct $job;

            impl $job {
                pub const SCHEDULE: Schedule = Schedule {
                    name: concat!($context, ".realtime-outbox-cleanup"),
                    target: $context,
                    statement_seconds: NonZeroU32::new(10).unwrap(),
                    idle_transaction_seconds: NonZeroU32::new(10).unwrap(),
                    pass_timeout: Duration::from_secs(40),
                };
            }

            pub async fn $run(
                interval_ms: i32,
                target: Endpoint<'_>,
                control: Endpoint<'_>,
                owner: &str,
            ) -> Result<Done, Error> {
                run(&$job::SCHEDULE, interval_ms, target, control, owner).await
            }
        )*

        /// Every context with a realtime outbox.
        pub const CONTEXTS: &[&str] = &[$($context),*];
    };
}

cleanups! {
    Catalog, run_catalog => "catalog";
    Discovery, run_discovery => "discovery";
    Marketplace, run_marketplace => "marketplace";
    PlatformOperations, run_platform_operations => "platform-operations";
    Pricing, run_pricing => "pricing";
}

/// One pass, a transaction for each batch. `due` and `ran` count the batches, and
/// `acted` those that deleted a patch. A batch of less than half its limit is the last:
/// what is left is held, or has only just expired.
async fn run(
    schedule: &Schedule,
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| {
        let (mut ran, mut acted) = (0, 0);
        loop {
            let deleted = steps.on(schedule.target, prune).await?;
            ran += 1;
            acted += u64::from(deleted > 0);
            if deleted < LIMIT / 2 || steps.elapsed() >= WORKS_FOR {
                break;
            }
        }
        let due = ran;
        Ok(JobPass::Ran { due, ran, acted }.into())
    };
    run_steps_fenced(schedule, interval_ms, target, control, owner, work).await
}
