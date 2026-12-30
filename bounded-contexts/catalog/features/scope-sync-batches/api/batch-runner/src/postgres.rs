//! The job: its statements and transactions.
use crate::batch::{Budget, status};
use catalog_source_observation_run_status::{
    RunStatus,
    linked_run::{
        LINKED_RUN_SQL, LinkedRunError, LinkedRunQuery, LinkedRunRead, LinkedRunRow, RunOwner,
        observe_linked_run,
    },
};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::postgres::{
    Handler,
    job::Schedule,
    steps::{Steps, run_steps_fenced},
};
use serde_json::Value;
use std::{num::NonZeroU32, time::Duration};

const CATALOG: &str = "catalog";
/// No scope is taken later in a pass than this.
const STARTING: Duration = Duration::from_secs(10);

/// `claimCandidate`: the running scope that nobody has seen to for the longest time.
pub(crate) const LOOK: &str = "WITH candidate AS (
       SELECT u.batch_id, u.scope_record_id
       FROM catalog_scope_sync_batch_units u
       JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
       WHERE u.state = 'running' AND b.status IN ('queued', 'running')
         AND u.sync_run_id IS NOT NULL
         AND (u.claimed_until IS NULL OR u.claimed_until < now())
       ORDER BY u.updated_at ASC, b.created_at ASC, u.ordinal ASC
       FOR UPDATE OF u SKIP LOCKED
       LIMIT 1
     )
     UPDATE catalog_scope_sync_batch_units u
     SET claim_owner_id = $1,
         claimed_until = now() + interval '120 seconds',
         updated_at = now()
     FROM candidate, catalog_scope_sync_batches b
     WHERE u.batch_id = candidate.batch_id AND u.scope_record_id = candidate.scope_record_id
       AND b.batch_id = u.batch_id
     RETURNING u.batch_id, u.scope_record_id, u.sync_run_id, b.budget, b.event_context";
/// Whoever takes this row before ending a scope finds the batch's other scopes as they are.
const HOLD: &str = "SELECT FROM catalog_scope_sync_batches WHERE batch_id = $1 FOR UPDATE";
/// `recordTerminal`
const END: &str = "UPDATE catalog_scope_sync_batch_units
     SET state = $3, error_message = $4, claim_owner_id = NULL, claimed_until = NULL,
         completed_at = now(), updated_at = now()
     WHERE batch_id = $1 AND scope_record_id = $2 AND state = 'running'";
/// `refreshBatchStatus`
const STATES: &str = "SELECT state FROM catalog_scope_sync_batch_units WHERE batch_id = $1";
const REFRESH: &str = "UPDATE catalog_scope_sync_batches
     SET status = $2, updated_at = now(), completed_at = CASE WHEN $3 THEN now() ELSE NULL END
     WHERE batch_id = $1";

/// `OPERATOR_CANCELLED_INTEGRATION_IMPORT_MESSAGE`
pub(crate) const CANCELLED: &str = "Operator cancelled provider import job.";
pub(crate) const NOT_FOUND: &str = "Scope Sync Run was not found while reconciling the batch unit.";
const UNREADABLE: &str = "Scope Sync Run could not be read.";

/// Public so the host's registry reads its schedule.
pub struct Batches;

impl Batches {
    pub const SCHEDULE: Schedule = Schedule {
        name: "catalog.scope-sync-batches",
        target: CATALOG,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass for the parity fixture. No host has the job before it starts scopes too.
pub async fn run_served(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| pass(steps, owner).await;
    run_steps_fenced(
        &Batches::SCHEDULE,
        interval_ms,
        target,
        control,
        owner,
        work,
    )
    .await
}

/// `processNext`
async fn pass(steps: &mut Steps<'_>, owner: &str) -> Result<Done, Error> {
    let (mut seen, mut ended) = (0_u32, 0);
    while steps.active() && steps.elapsed() < STARTING {
        let look = async |handler: &mut Handler<'_>| look(handler, owner).await;
        let Some(looked) = steps.on(CATALOG, look).await? else {
            break;
        };
        seen += 1;
        ended += u64::from(looked.has_ended);
        if !Budget::read(&looked.budget).is_some_and(|budget| budget.has_another(seen)) {
            break;
        }
    }
    let pass = JobPass::Ran {
        due: seen.into(),
        ran: seen.into(),
        acted: ended,
    };
    Ok(pass.into())
}

struct Looked {
    budget: Value,
    has_ended: bool,
}

/// `processClaim` of a scope whose run was started: reads the run, and ends the scope once the
/// run has ended. One transaction, so a scope that ended has always told its batch.
async fn look(handler: &mut Handler<'_>, owner: &str) -> Result<Option<Looked>, Error> {
    let taken = handler.prepare(LOOK).await?;
    let taken = handler.query(&taken, &[&owner]).await?;
    let Some(row) = taken.first() else {
        return Ok(None);
    };
    let get = |at: usize| row.try_get::<_, String>(at).map_err(|_| Error::State);
    let (batch, scope, run) = (get(0)?, get(1)?, get(2)?);
    let budget: Value = row.try_get(3).map_err(|_| Error::State)?;
    let context: Value = row.try_get(4).map_err(|_| Error::State)?;
    let end = match observed(handler, &run, &context).await? {
        Observed::Open => None,
        Observed::Completed => Some(("completed", None)),
        Observed::Failed(words) => Some(("failed", Some(words))),
    };
    if let Some((state, words)) = &end {
        finish(handler, &batch, &scope, state, words.as_deref()).await?;
    }
    Ok(Some(Looked {
        budget,
        has_ended: end.is_some(),
    }))
}

enum Observed {
    Open,
    Completed,
    Failed(String),
}

/// `getCatalogSyncRun`, and what the worker makes of its status.
async fn observed(handler: &Handler<'_>, run: &str, context: &Value) -> Result<Observed, Error> {
    let of = |at: &str| {
        context
            .pointer(at)
            .and_then(Value::as_str)
            .unwrap_or_default()
    };
    let (tenant, account, user) = (
        of("/tenantId"),
        of("/audit/forAccountId"),
        of("/audit/performedByUserId"),
    );
    let read = handler.prepare(LINKED_RUN_SQL).await?;
    let keys = [run, tenant, account, user, CANCELLED];
    let [run_, tenant_, account_, user_, cancelled_] = &keys;
    let rows = handler
        .query(&read, &[run_, tenant_, account_, user_, cancelled_])
        .await?;
    let row = match rows.first() {
        Some(row) => match linked(row) {
            Some(row) => Some(row),
            None => return Ok(Observed::Failed(UNREADABLE.into())),
        },
        None => None,
    };
    let mut answer = Answer { keys, row };
    let owner = RunOwner::from_admitted_context(tenant, account, user);
    Ok(match observe_linked_run(&mut answer, run, owner).await {
        Ok(Some(run)) => match run.status {
            RunStatus::Completed => Observed::Completed,
            RunStatus::Queued | RunStatus::Running => Observed::Open,
            _ => Observed::Failed(run.support_diagnostic.ok_or(Error::State)?),
        },
        Ok(None) | Err(LinkedRunError::InvalidRequest) => Observed::Failed(NOT_FOUND.into()),
        Err(LinkedRunError::InvalidSnapshot) => Observed::Failed(UNREADABLE.into()),
        Err(LinkedRunError::Storage(error)) => return Err(error),
    })
}

fn linked(row: &tokio_postgres::Row) -> Option<LinkedRunRow> {
    let text = |at: usize| row.try_get::<_, Option<String>>(at).ok();
    let row = serde_json::json!({
        "job_id": text(0)?,
        "fanout": text(1)?,
        "run_error": text(2)?,
        "selected": row.try_get::<_, Option<i32>>(3).ok()?,
        "links": row.try_get::<_, Option<Value>>(4).ok()?,
    });
    serde_json::from_value(row).ok()
}

/// The row that was read, for the reader that says what it means.
struct Answer<'a> {
    keys: [&'a str; 5],
    row: Option<LinkedRunRow>,
}

impl LinkedRunRead for Answer<'_> {
    type Error = Error;

    async fn linked_run(
        &mut self,
        query: LinkedRunQuery<'_>,
    ) -> Result<Option<LinkedRunRow>, Error> {
        if query.bindings() != self.keys {
            return Err(Error::State);
        }
        Ok(self.row.take())
    }
}

/// `recordTerminal`
async fn finish(
    handler: &mut Handler<'_>,
    batch: &str,
    scope: &str,
    state: &str,
    words: Option<&str>,
) -> Result<(), Error> {
    let hold = handler.prepare(HOLD).await?;
    handler.query(&hold, &[&batch]).await?;
    let end = handler.prepare(END).await?;
    if handler
        .execute(&end, &[&batch, &scope, &state, &words])
        .await?
        != 1
    {
        return Err(Error::State);
    }
    let states = handler.prepare(STATES).await?;
    let states = handler.query(&states, &[&batch]).await?;
    let states: Vec<String> = states
        .iter()
        .map(|row| row.try_get(0).map_err(|_| Error::State))
        .collect::<Result<_, _>>()?;
    let (status, has_ended) = status(&states);
    let refresh = handler.prepare(REFRESH).await?;
    handler
        .execute(&refresh, &[&batch, &status, &has_ended])
        .await?;
    Ok(())
}
