//! What the control database holds of all workers, and how many parts of long jobs wait in each
//! context. It has connections of its own, so a long read never keeps a lease from being renewed.

use crate::Board;
use chase_sets_projection_runner::postgres::row::node_row;
use chase_sets_projection_schedule::{
    Cause, Failure,
    postgres::{Address, Reader},
};
use serde_json::{Map, Value, json};

/// `readWorkerHeartbeatHistory`: the workers seen in the last ten minutes, and of the others the newest
/// hundred of a week.
pub(crate) const WORKERS: &str = "WITH snapshot AS (SELECT statement_timestamp() AS snapshot_at), \
    known AS ( \
      SELECT heartbeat.worker_id, heartbeat.worker_kind, heartbeat.metadata, heartbeat.started_at, \
        heartbeat.heartbeat_at, \
        heartbeat.heartbeat_at >= snapshot.snapshot_at - interval '10 minutes' AS is_recent, \
        heartbeat.heartbeat_at >= snapshot.snapshot_at - interval '7 days' AS is_told \
      FROM platform_worker_heartbeats AS heartbeat CROSS JOIN snapshot \
    ), \
    expired AS ( \
      SELECT * FROM known WHERE NOT is_recent AND is_told \
      ORDER BY heartbeat_at DESC, worker_id DESC LIMIT 100 \
    ) \
    SELECT to_jsonb(worker) - 'is_recent' - 'is_told' AS worker \
    FROM (SELECT * FROM known WHERE is_recent UNION ALL SELECT * FROM expired) AS worker \
    ORDER BY heartbeat_at DESC, worker_id DESC";

pub(crate) const RUNNERS: &str = "SELECT runner_name, runner_kind, owner_id, fencing_token, state, \
      last_processed, last_error, last_ran_at, updated_at \
    FROM platform_runner_statuses ORDER BY runner_name";

pub(crate) const LEASES: &str = "SELECT lease_name, owner_id, fencing_token, expires_at, metadata, \
      acquired_at, renewed_at \
    FROM platform_control_leases ORDER BY lease_name";

pub(crate) const SNAPSHOTS: &str = "SELECT projection_key, target_context_name, projection_name, \
      runner_name, owner_id, fencing_token, status, updated_at \
    FROM platform_projection_status_snapshots ORDER BY target_context_name, projection_name";

pub(crate) const INTENTS: &str = "SELECT \
      COUNT(*) FILTER (WHERE state = 'queued')::integer AS queued_count, \
      COUNT(*) FILTER (WHERE state = 'claimed')::integer AS claimed_count, \
      COUNT(*) FILTER (WHERE state = 'failed')::integer AS failed_count, \
      COUNT(*) FILTER (WHERE state = 'expired')::integer AS expired_count, \
      COUNT(*) FILTER (WHERE state = 'claimed' AND claimed_until <= now())::integer AS stale_claim_count, \
      MIN(created_at) FILTER (WHERE state = 'queued') AS oldest_queued_at, \
      MIN(claimed_until) FILTER (WHERE state = 'claimed') AS oldest_claimed_at \
    FROM platform_projection_wake_intents";

pub(crate) const BREAKDOWN: &str = "SELECT priority_lane, origin, state, source_context_name, \
      target_context_name, projection_name, checkpoint_key, COUNT(*)::integer AS intent_count, \
      MIN(created_at) AS oldest_created_at, MAX(attempt_count)::integer AS max_attempt_count \
    FROM platform_projection_wake_intents \
    GROUP BY priority_lane, origin, state, source_context_name, target_context_name, projection_name, checkpoint_key \
    ORDER BY priority_lane, origin, state, source_context_name, target_context_name, projection_name, checkpoint_key";

/// `summarizeWorkUnits` of one table, over all of its jobs.
macro_rules! units {
    ($table:literal) => {
        concat!(
            "SELECT count(*)::integer AS total, \
              count(*) FILTER (WHERE state = 'queued')::integer AS queued, \
              count(*) FILTER (WHERE state = 'running')::integer AS running, \
              count(*) FILTER (WHERE state = 'completed')::integer AS completed, \
              count(*) FILTER (WHERE state = 'failed')::integer AS failed, \
              count(*) FILTER (WHERE state = 'skipped')::integer AS skipped, \
              count(*) FILTER (WHERE state = 'running' AND claimed_until > now())::integer AS \"activeClaims\", \
              count(*) FILTER (WHERE state = 'running' AND claimed_until <= now())::integer AS \"expiredClaims\" \
            FROM ",
            $table
        )
    };
}

/// A kind of long job that works in parts: its name, its context, and how its parts are counted.
pub(crate) struct Workflow {
    pub name: &'static str,
    pub context: &'static str,
    pub sql: &'static str,
}

/// In the order in which the TypeScript worker tells them.
pub(crate) const WORKFLOWS: [Workflow; 6] = [
    Workflow {
        name: "catalog.source-observation-bulk-review",
        context: "catalog",
        sql: units!("catalog_source_observation_bulk_review_work_units"),
    },
    Workflow {
        name: "catalog.source-observation-integration",
        context: "catalog",
        sql: units!("catalog_source_observation_integration_work_units"),
    },
    Workflow {
        name: "catalog.authoring-bulk",
        context: "catalog",
        sql: units!("catalog_authoring_bulk_work_units"),
    },
    Workflow {
        name: "inventory.import-batch",
        context: "inventory",
        sql: units!("inventory_import_batch_work_units"),
    },
    Workflow {
        name: "pricing.recommendations",
        context: "pricing",
        sql: units!("pricing_recommendation_work_units"),
    },
    Workflow {
        name: "settlement.payout-reconciliation",
        context: "settlement",
        sql: units!("settlement_payout_reconciliation_work_units"),
    },
];

/// Two connections to the control database and one to each context that has such jobs, each opened
/// when it is first needed.
pub struct Postgres<'a> {
    /// Of the readiness and of this worker's own line, which must not wait for a status.
    own: Reader<'a>,
    control: Reader<'a>,
    contexts: Vec<(&'a str, Reader<'a>)>,
}

impl<'a> Postgres<'a> {
    /// A context that is not given is left out of the status.
    pub fn new(control: Address<'a>, contexts: &[(&'a str, Address<'a>)]) -> Self {
        let contexts = contexts.iter();
        Self {
            own: Reader::new(control),
            control: Reader::new(control),
            contexts: contexts
                .map(|(name, at)| (*name, Reader::new(*at)))
                .collect(),
        }
    }

    async fn workflows(&self) -> Result<Vec<Value>, Failure> {
        let mut told = Vec::new();
        for Workflow { name, context, sql } in WORKFLOWS {
            let of = self.contexts.iter().find(|(of, _)| *of == context);
            let Some((_, reader)) = of else { continue };
            let mut summary = one(all(reader, sql).await?)?;
            summary.insert("workflowName".to_owned(), name.into());
            summary.insert("jobId".to_owned(), Value::Null);
            told.push(json!({ "workflowName": name, "summary": summary }));
        }
        Ok(told)
    }
}

type Named = Map<String, Value>;

async fn all(db: &Reader<'_>, sql: &'static str) -> Result<Vec<Named>, Failure> {
    let rows = db.rows(sql).await?;
    let rows = rows.iter().map(node_row).collect::<Result<_, _>>();
    rows.map_err(|_| Cause::Refused.into())
}

fn one(mut rows: Vec<Named>) -> Result<Named, Failure> {
    rows.pop().ok_or_else(|| Cause::Refused.into())
}

fn values(rows: Vec<Named>) -> Value {
    rows.into_iter().map(Value::Object).collect()
}

/// Its columns under the names the TypeScript worker gives them.
fn camel(row: Named) -> Named {
    let named = row.into_iter().map(|(name, value)| {
        let mut words = name.split('_');
        let first = words.next().unwrap_or_default().to_owned();
        let name = words.fold(first, |name, word| {
            let (head, tail) = word.split_at(1.min(word.len()));
            name + &head.to_ascii_uppercase() + tail
        });
        (name, value)
    });
    named.collect()
}

impl Board for Postgres<'_> {
    async fn is_alive(&self) -> Result<(), Failure> {
        self.own.rows("SELECT 1").await.map(drop)
    }

    async fn beat(&self, sql: &'static str, of: [&str; 3]) -> Result<(), Failure> {
        self.own.run(sql, &of).await.map(drop)
    }

    async fn status(&self) -> Result<Map<String, Value>, Failure> {
        let control = &self.control;
        let workflows = self.workflows().await?;
        let intents = camel(one(all(control, INTENTS).await?)?);
        let breakdown = all(control, BREAKDOWN).await?;
        let breakdown = breakdown.into_iter().map(camel).collect();
        let workers = all(control, WORKERS).await?.into_iter();
        let workers = workers.filter_map(|mut row| row.remove("worker"));
        Ok(Map::from_iter([
            ("durableWorkflows".to_owned(), workflows.into()),
            ("projectionWakeIntents".to_owned(), intents.into()),
            (
                "projectionWakeIntentBreakdown".to_owned(),
                values(breakdown),
            ),
            ("workers".to_owned(), workers.collect()),
            ("runners".to_owned(), values(all(control, RUNNERS).await?)),
            ("leases".to_owned(), values(all(control, LEASES).await?)),
        ]))
    }

    async fn snapshots(&self) -> Result<Value, Failure> {
        all(&self.control, SNAPSHOTS).await.map(values)
    }
}
