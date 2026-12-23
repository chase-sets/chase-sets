use crate::{
    Direction, Proof, Snapshot, certified, expected_sources, fact, opportunity_stream, proven,
};
pub use chase_sets_projection_runner::postgres::{
    Endpoint, Error,
    job::{JobPass, Schedule},
};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Handler,
        append::now,
        job::{Job, Write, run_job_fenced},
    },
};
use serde_json::Value;
use std::num::NonZeroU32;
use std::time::Duration;

/// The most orders one pass publishes, and one backfill page holds.
const LIMIT: i64 = 100;

/// The incumbent's `isolationLevel`. It must come before the first statement
/// that takes a snapshot, which preparing a query does and preparing this or the
/// table lock does not.
const ISOLATE: &str = "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ";
/// How much work `PICK` would find, as far as one pass takes it.
pub(crate) const PENDING: &str = "SELECT 1
     FROM marketplace_review_opportunity_work AS work WHERE generation > published_generation
       AND (last_fact IS NOT NULL OR EXISTS (SELECT 1 FROM marketplace_review_order_sources AS source WHERE source.order_id = work.order_id))
     LIMIT $1";
/// Whether the backfill of this source generation is finished.
const FINISHED: &str = "SELECT 1 FROM marketplace_review_opportunity_backfill
     WHERE source_generation = $1 AND completed";
/// The checkpoint and generation of every source projection that is certified:
/// active, at its revision, recovered, and without a blocked stream.
pub(crate) const PROOF: &str = "SELECT checkpoint.projection_name, checkpoint.last_global_position::text AS position,
       generation.active_generation::text AS generation
     FROM event_subscription_checkpoints AS checkpoint
     JOIN event_projection_recovery_markers AS recovery
       ON recovery.projection_kind = 'subscription' AND recovery.projection_key = checkpoint.checkpoint_key
      AND recovery.last_global_position >= checkpoint.last_global_position
     JOIN event_projection_group_generations AS generation
       ON generation.target_context_name = 'marketplace'
      AND generation.projection_name = checkpoint.projection_name AND generation.state = 'active'
     JOIN event_projection_group_revisions AS revision
       ON revision.target_context_name = 'marketplace' AND revision.projection_name = checkpoint.projection_name
      AND revision.projection_revision = CASE WHEN checkpoint.projection_name = 'marketplace-review-projection' THEN 2 ELSE 1 END
     JOIN jsonb_to_recordset($1::text::jsonb) AS expected(name text, source text, version integer)
       ON expected.name = checkpoint.projection_name AND expected.source = checkpoint.source_context_name
      AND expected.version = checkpoint.subscription_version
     WHERE NOT EXISTS (
       SELECT 1 FROM event_projection_blocked_streams AS blocked
       WHERE blocked.projection_key = checkpoint.checkpoint_key AND blocked.state <> 'resolved'
     )";
/// The last fact of the streams the two local projections read.
pub(crate) const HEAD: &str =
    "SELECT COALESCE(MAX(global_position), 0)::text AS position FROM event_store_events
     WHERE stream_id LIKE 'marketplace.review-%'
       AND stream_id NOT LIKE 'marketplace.review-opportunity-%'";
/// Taken before the snapshot, so that a table a rebuild truncates is read whole
/// or waited for.
pub(crate) const HOLD: &str =
    "LOCK TABLE marketplace_review_order_sources, marketplace_review_eligibility_pages,
            marketplace_review_pages IN ACCESS SHARE MODE";
/// The next order whose snapshot changed since it was published.
pub(crate) const PICK: &str = "SELECT order_id, generation::text AS generation, published_stream_version, last_fact
             FROM marketplace_review_opportunity_work AS work WHERE generation > published_generation
               AND (last_fact IS NOT NULL OR EXISTS (SELECT 1 FROM marketplace_review_order_sources AS source WHERE source.order_id = work.order_id))
             ORDER BY order_id LIMIT 1 FOR UPDATE SKIP LOCKED";
/// `readSnapshot`'s two reads.
pub(crate) const ORDER: &str = "SELECT buyer_account_id, seller_account_id FROM marketplace_review_order_sources WHERE order_id = $1";
pub(crate) const DIRECTIONS: &str = "SELECT eligibility.author_role, eligibility.eligible_at::text AS eligible_at,
       eligibility.effective_deadline_at::text AS effective_deadline_at, eligibility.submission_state,
       (eligibility.submission_state = 'held' OR COALESCE(active.held, false)) AS held,
       active.review_id AS active_review_id, active.revealed_at::text AS active_review_revealed_at
     FROM marketplace_review_eligibility_pages AS eligibility
     JOIN marketplace_review_order_sources AS source ON source.order_id = eligibility.order_id
     LEFT JOIN marketplace_review_pages AS active ON active.order_id = eligibility.order_id
       AND active.author_account_id = eligibility.author_account_id
       AND active.subject_account_id = eligibility.subject_account_id AND active.status = 'active'
     WHERE eligibility.order_id = $1 AND (
       (eligibility.author_role = 'buyer' AND eligibility.author_account_id = source.buyer_account_id
         AND eligibility.subject_account_id = source.seller_account_id) OR
       (eligibility.author_role = 'seller' AND eligibility.author_account_id = source.seller_account_id
         AND eligibility.subject_account_id = source.buyer_account_id))";
pub(crate) const ACKNOWLEDGE: &str =
    "UPDATE marketplace_review_opportunity_work SET published_generation = $2,
               published_stream_version = $3, last_fact = $4::text::jsonb
             WHERE order_id = $1 AND generation = $2";
/// Starts over for a new source generation, and only then.
pub(crate) const START: &str = "INSERT INTO marketplace_review_opportunity_backfill (source_generation) VALUES ($1)
           ON CONFLICT (singleton) DO UPDATE SET source_generation = EXCLUDED.source_generation,
             after_order_id = '', completed = false
           WHERE marketplace_review_opportunity_backfill.source_generation <> EXCLUDED.source_generation";
pub(crate) const CURSOR: &str =
    "SELECT after_order_id, completed FROM marketplace_review_opportunity_backfill FOR UPDATE";
pub(crate) const PAGE: &str = "SELECT order_id FROM (
             SELECT order_id FROM marketplace_review_order_sources
             UNION SELECT order_id FROM marketplace_review_opportunity_work
           ) AS orders WHERE order_id > $1 ORDER BY order_id LIMIT 100";
pub(crate) const MARK: &str = "INSERT INTO marketplace_review_opportunity_work (order_id, backfill_generation) VALUES ($1, $2)
             ON CONFLICT (order_id) DO UPDATE SET generation = marketplace_review_opportunity_work.generation + 1,
               backfill_generation = EXCLUDED.backfill_generation, updated_at = now()
             WHERE marketplace_review_opportunity_work.backfill_generation IS DISTINCT FROM EXCLUDED.backfill_generation";
pub(crate) const ADVANCE: &str =
    "UPDATE marketplace_review_opportunity_backfill SET after_order_id = $1, completed = $2
           WHERE source_generation = $3";

const fn schedule(name: &'static str) -> Schedule {
    Schedule {
        name,
        target: "marketplace",
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(40),
    }
}

/// One leased pass of `marketplace.review-opportunity-publication`.
pub async fn run_publication(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&Publication, interval_ms, target, control, owner).await
}

/// One leased pass of `marketplace.review-opportunity-backfill`.
pub async fn run_backfill(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<JobPass, Error> {
    run_job_fenced(&Backfill, interval_ms, target, control, owner).await
}

/// Public so the host's registry reads its schedule.
pub struct Publication;
impl Job for Publication {
    const SCHEDULE: Schedule = schedule("marketplace.review-opportunity-publication");
    /// A turn to publish one order, which it picks itself.
    type Item = ();

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<()>, Error> {
        let statement = handler.prepare(PENDING).await?;
        let pending = handler.query(&statement, &[&LIMIT]).await?.len();
        if pending == 0 || proof(handler).await?.is_none() {
            return Ok(Vec::new());
        }
        Ok(vec![(); pending])
    }

    async fn run(&self, handler: &mut Handler<'_>, (): &()) -> Result<bool, Error> {
        for sql in [ISOLATE, HOLD] {
            let statement = handler.prepare(sql).await?;
            handler.execute(&statement, &[]).await?;
        }
        let Some(proof) = proof(handler).await? else {
            return Ok(false);
        };
        let statement = handler.prepare(PICK).await?;
        let picked = handler.query_unless_moved(&statement, &[]).await?;
        let Some(work) = picked.as_ref().and_then(|rows| rows.first()) else {
            return Ok(false);
        };
        let order: String = work.try_get(0).map_err(|_| Error::State)?;
        let generation: String = work.try_get(1).map_err(|_| Error::State)?;
        let version: i32 = work.try_get(2).map_err(|_| Error::State)?;
        let last: Option<Value> = work.try_get(3).map_err(|_| Error::State)?;
        let Some(snapshot) = snapshot(handler, &order, last.as_ref()).await? else {
            return Ok(false);
        };
        let payload =
            fact(&order, &generation, &snapshot, &proof, &now()?).ok_or(Error::Handler)?;
        let text = js::stringify(&payload);
        handler
            .append_as_system(vec![Write {
                stream: opportunity_stream(&order),
                length: usize::try_from(version).map_err(|_| Error::State)?,
                events: vec![(crate::CHANGED, payload)],
            }])
            .await?;
        let generation: i64 = generation.parse().map_err(|_| Error::State)?;
        let published = version.checked_add(1).ok_or(Error::State)?;
        let statement = handler.prepare(ACKNOWLEDGE).await?;
        let acknowledged = handler
            .execute(&statement, &[&order, &generation, &published, &text])
            .await?;
        if acknowledged == 1 {
            Ok(true)
        } else {
            Err(Error::Handler)
        }
    }
}

/// Public so the host's registry reads its schedule.
pub struct Backfill;
impl Job for Backfill {
    const SCHEDULE: Schedule = schedule("marketplace.review-opportunity-backfill");
    /// The next page.
    type Item = ();

    async fn due(&self, handler: &mut Handler<'_>) -> Result<Vec<()>, Error> {
        let Some(sources) = certified(&sources(handler).await?) else {
            return Ok(Vec::new());
        };
        let statement = handler.prepare(FINISHED).await?;
        let finished = handler.query(&statement, &[&sources.generation]).await?;
        Ok(if finished.is_empty() {
            vec![()]
        } else {
            Vec::new()
        })
    }

    async fn run(&self, handler: &mut Handler<'_>, (): &()) -> Result<bool, Error> {
        let Some(Proof { generation, .. }) = proof(handler).await? else {
            return Ok(false);
        };
        let statement = handler.prepare(START).await?;
        handler.execute(&statement, &[&generation]).await?;
        let statement = handler.prepare(CURSOR).await?;
        let cursor = handler.query(&statement, &[]).await?;
        let cursor = cursor.first().ok_or(Error::State)?;
        let mut after: String = cursor.try_get(0).map_err(|_| Error::State)?;
        if cursor.try_get(1).map_err(|_| Error::State)? {
            return Ok(false);
        }
        let statement = handler.prepare(PAGE).await?;
        let page = handler.query(&statement, &[&after]).await?;
        let statement = handler.prepare(MARK).await?;
        for row in &page {
            after = row.try_get(0).map_err(|_| Error::State)?;
            handler.execute(&statement, &[&after, &generation]).await?;
        }
        let last = (page.len() as i64) < LIMIT;
        let statement = handler.prepare(ADVANCE).await?;
        handler
            .execute(&statement, &[&after, &last, &generation])
            .await?;
        Ok(true)
    }
}

/// Each certified source projection: its name, position and generation.
async fn sources(handler: &Handler<'_>) -> Result<Vec<(String, i64, String)>, Error> {
    let statement = handler.prepare(PROOF).await?;
    let rows = handler
        .query(&statement, &[&expected_sources().to_string()])
        .await?;
    rows.iter()
        .map(|row| {
            let position: String = row.try_get(1).map_err(|_| Error::State)?;
            Ok((
                row.try_get(0).map_err(|_| Error::State)?,
                position.parse().map_err(|_| Error::State)?,
                row.try_get(2).map_err(|_| Error::State)?,
            ))
        })
        .collect()
}

/// `readOpportunitySourceProof`.
async fn proof(handler: &Handler<'_>) -> Result<Option<Proof>, Error> {
    let Some(sources) = certified(&sources(handler).await?) else {
        return Ok(None);
    };
    let statement = handler.prepare(HEAD).await?;
    let rows = handler.query(&statement, &[]).await?;
    let head: String = rows
        .first()
        .ok_or(Error::State)?
        .try_get(0)
        .map_err(|_| Error::State)?;
    Ok(proven(sources, head.parse().map_err(|_| Error::State)?))
}

/// `readSnapshot`: None for an order that was never seen.
async fn snapshot(
    handler: &Handler<'_>,
    order: &str,
    last: Option<&Value>,
) -> Result<Option<Snapshot>, Error> {
    let statement = handler.prepare(ORDER).await?;
    let rows = handler.query(&statement, &[&order]).await?;
    let Some(source) = rows.first() else {
        return match last {
            None | Some(Value::Null) => Ok(None),
            Some(fact) => Snapshot::gone(fact).map(Some).ok_or(Error::State),
        };
    };
    let mut snapshot = Snapshot {
        buyer: source.try_get(0).map_err(|_| Error::State)?,
        seller: source.try_get(1).map_err(|_| Error::State)?,
        ..Snapshot::default()
    };
    let statement = handler.prepare(DIRECTIONS).await?;
    for row in handler.query(&statement, &[&order]).await? {
        let role: String = row.try_get(0).map_err(|_| Error::State)?;
        let direction = Direction {
            eligible: row.try_get(1).map_err(|_| Error::State)?,
            deadline: row.try_get(2).map_err(|_| Error::State)?,
            state: row.try_get(3).map_err(|_| Error::State)?,
            held: row.try_get(4).map_err(|_| Error::State)?,
            review: row.try_get(5).map_err(|_| Error::State)?,
            revealed: row.try_get(6).map_err(|_| Error::State)?,
        };
        match role.as_str() {
            "buyer" => snapshot.from_buyer.get_or_insert(direction),
            "seller" => snapshot.from_seller.get_or_insert(direction),
            _ => return Err(Error::State),
        };
    }
    Ok(Some(snapshot))
}
