//! The job: its statements and transactions.
use crate::batch::{Budget, Failure, failures, has_another, safe, status};
use catalog_source_observation_run_status::{
    RunStatus,
    linked_run::{
        LINKED_RUN_SQL, LinkedRunError, LinkedRunQuery, LinkedRunRead, LinkedRunRow, RunOwner,
        observe_linked_run,
    },
};
use chase_sets_catalog_bulk_review_jobs_runner::promotion::rollout::{self, Rollout, Work};
use chase_sets_catalog_integration_jobs_runner::postgres::{Reads, WINDOWS, texts};
pub use chase_sets_projection_runner::postgres::{Endpoint, Error, job::JobPass, sweeps::Done};
use chase_sets_projection_runner::{
    js,
    postgres::{
        Handler,
        job::Schedule,
        steps::{Steps, run_steps_fenced},
        sweeps::Failed,
    },
};
use serde_json::{Value, json};
use std::{
    cell::RefCell, collections::HashMap, num::NonZeroU32, sync::OnceLock, time::Duration,
};

pub mod counts;
mod paid;
pub mod planned;
mod requests;
mod start;
#[cfg(test)]
pub(crate) use paid::ASKED_ALREADY;
use paid::Purse;
use requests::{Advanced, advance};
pub use requests::{
    Closed, answered,
    current::{Current, current},
};
use start::at;
pub use start::{Start, Started, start};

const CATALOG: &str = "catalog";
const TCGPLAYER: &str = "tcgplayer";
/// No scope is taken later in a pass than this. The import lane, which has its pass begin with this,
/// takes no job after 5 seconds.
const STARTING: Duration = Duration::from_secs(3);
/// On this attempt and any later one a scope that the database did not let start has failed.
const ATTEMPTS: i32 = 5;

/// When the operator chose to import again, of batch `b`.
macro_rules! since {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            "CASE WHEN b.preview->>'importAgain' = 'true' THEN
                 to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') END",
            $after
        )
    };
}

/// The queued scopes of `claimNext`.
const QUEUED: &str = "SELECT u.batch_id, u.scope_record_id, u.provider_keys, b.budget
     FROM catalog_scope_sync_batch_units u
     JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
     WHERE u.state = 'queued' AND b.status IN ('queued', 'running')
       AND (u.claimed_until IS NULL OR u.claimed_until < now())
     ORDER BY b.created_at ASC, u.ordinal ASC
     LIMIT 100";
/// The scopes that failed of the batches in `$1`.
const FAILED: &str = "SELECT batch_id, provider_keys, error_message
     FROM catalog_scope_sync_batch_units
     WHERE batch_id = ANY($1) AND state = 'failed'";
const ACTIVE: &str = "SELECT provider_key, count(*)
     FROM catalog_scope_sync_batch_units u
     JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
     CROSS JOIN LATERAL unnest(u.provider_keys) AS provider_key
     WHERE u.state = 'running' AND b.status IN ('queued', 'running')
     GROUP BY provider_key";
/// Has a queued scope until the transaction ends, unless somebody else took it meanwhile.
const TAKE: &str = since!(
    "SELECT u.batch_id, u.scope_record_id, u.sync_run_id, b.budget, b.event_context,
            u.plan->'scope', u.attempt_count, u.state = 'queued', ",
    ", u.plan->'participationPreview'->'units'
     FROM catalog_scope_sync_batch_units u
     JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
     WHERE u.batch_id = $1 AND u.scope_record_id = $2
       AND u.state = 'queued' AND b.status IN ('queued', 'running')
       AND (u.claimed_until IS NULL OR u.claimed_until < now())
     FOR UPDATE OF u SKIP LOCKED"
);
/// The claim of `claimNext` and `recordRunning` in one.
const STARTED: &str = "UPDATE catalog_scope_sync_batch_units
     SET state = 'running', sync_run_id = $3,
         attempt_count = attempt_count + CASE WHEN state = 'queued' THEN 1 ELSE 0 END,
         claim_owner_id = NULL, claimed_until = NULL, updated_at = now()
     WHERE batch_id = $1 AND scope_record_id = $2 AND state IN ('queued', 'running')";
/// `markBatchRunning`
const RUNNING: &str = "UPDATE catalog_scope_sync_batches SET status = 'running', updated_at = now()
     WHERE batch_id = $1 AND status = 'queued'";
/// Leaves a scope as it is for as long as a claim lasts, so that others have their turn.
const LEAVE: &str = "UPDATE catalog_scope_sync_batch_units
     SET claim_owner_id = $3, claimed_until = now() + interval '120 seconds',
         attempt_count = attempt_count + $4, updated_at = now()
     WHERE batch_id = $1 AND scope_record_id = $2 AND state IN ('queued', 'running')";

/// `claimCandidate`: the running scopes that nobody has seen to for the longest time.
const UNSEEN: &str = "SELECT u.batch_id, u.scope_record_id
     FROM catalog_scope_sync_batch_units u
     JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
     WHERE u.state = 'running' AND b.status IN ('queued', 'running')
       AND (u.claimed_until IS NULL OR u.claimed_until < now())
     ORDER BY u.updated_at ASC, b.created_at ASC, u.ordinal ASC
     LIMIT 10";
/// Takes one of them, unless somebody else has it or saw to it meanwhile.
const LOOK: &str = since!(
    "WITH candidate AS (
       SELECT u.batch_id, u.scope_record_id
       FROM catalog_scope_sync_batch_units u
       JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
       WHERE u.batch_id = $2 AND u.scope_record_id = $3
         AND u.state = 'running' AND b.status IN ('queued', 'running')
         AND (u.claimed_until IS NULL OR u.claimed_until < now())
       FOR UPDATE OF u SKIP LOCKED
     )
     UPDATE catalog_scope_sync_batch_units u
     SET claim_owner_id = $1,
         claimed_until = now() + interval '120 seconds',
         updated_at = now()
     FROM candidate, catalog_scope_sync_batches b
     WHERE u.batch_id = candidate.batch_id AND u.scope_record_id = candidate.scope_record_id
       AND b.batch_id = u.batch_id
     RETURNING u.batch_id, u.scope_record_id, u.sync_run_id, b.budget, b.event_context,
            u.plan->'scope', u.attempt_count, u.state = 'queued', ",
    ", u.plan->'participationPreview'->'units'"
);
/// Whoever has this row finds the batch's scopes as they are, and changes what it stands at in turn.
const HOLD: &str = "SELECT FROM catalog_scope_sync_batches WHERE batch_id = $1 FOR UPDATE";
/// Has a scope that still stands as this worker read it: on the same attempt, with the same run.
const STANDS: &str = "SELECT FROM catalog_scope_sync_batch_units u
     JOIN catalog_scope_sync_batches b ON b.batch_id = u.batch_id
     WHERE u.batch_id = $1 AND u.scope_record_id = $2 AND u.state IN ('queued', 'running')
       AND b.status IN ('queued', 'running')
       AND u.attempt_count = $3 AND u.sync_run_id IS NOT DISTINCT FROM $4
     FOR UPDATE OF u";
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
pub(crate) const NOT_ADVANCED: &str = "Scope Sync Run could not be advanced.";

/// Every variable that `Settings::read` asks for.
pub const SETTINGS: [&str; rollout::IMPORT_SETTINGS.len() + 4] = {
    let own = [
        rollout::WORKER_MODE,
        rollout::ENVIRONMENT,
        "NODE_ENV",
        WINDOWS,
    ];
    let mut all = [""; rollout::IMPORT_SETTINGS.len() + 4];
    let mut at = 0;
    while at < all.len() {
        all[at] = if at < own.len() {
            own[at]
        } else {
            rollout::IMPORT_SETTINGS[at - own.len()]
        };
        at += 1;
    }
    all
};

/// What the worker is set up with.
#[derive(Debug, Clone)]
pub struct Settings {
    imports: Rollout,
    /// Whose account the counts of a provider's sets and its usage belong to.
    environment: String,
    /// Whether requests for the operator's extension may be opened and closed.
    may_advance: bool,
}

impl Settings {
    /// Reads the variables the incumbent reads. An error names one that cannot be read, or the one
    /// that says a provider send window may be armed: an import asked for here belongs to none.
    pub fn read(variable: impl Fn(&str) -> Option<String>) -> Result<Self, &'static str> {
        if variable(WINDOWS).is_some_and(|value| value != "false") {
            return Err(WINDOWS);
        }
        let may_advance = rollout::may_work(&variable)?;
        let environment = paid::environment(&variable);
        let imports = Rollout::read(Work::Import, variable)?;
        Ok(Self {
            imports,
            environment,
            may_advance,
        })
    }
}

static SET_UP: OnceLock<Settings> = OnceLock::new();

/// Names the settings once, before the first pass. False if they were named already.
pub fn set_up(settings: Settings) -> bool {
    SET_UP.set(settings).is_ok()
}

/// What the import lane sees to before its jobs, in its own pass, after the host has named the
/// settings.
pub async fn see_to(steps: &mut Steps<'_>, owner: &str) -> Result<Done, Error> {
    let settings = SET_UP.get().ok_or(Error::Session)?;
    pass(steps, owner, settings).await
}

/// A pass of its own, for the parity fixture.
struct Batches;

impl Batches {
    const SCHEDULE: Schedule = Schedule {
        name: "catalog.scope-sync-batches",
        target: CATALOG,
        statement_seconds: NonZeroU32::new(15).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        pass_timeout: Duration::from_secs(60),
    };
}

/// One leased pass without the import lane, for the parity fixture.
pub async fn run_served(
    interval_ms: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
    owner: &str,
    settings: &Settings,
) -> Result<Done, Error> {
    let work = async |steps: &mut Steps<'_>| pass(steps, owner, settings).await;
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

/// `processNext`, after the requests for the operator's extension had their turn: one that nobody
/// answered in time is closed, and the next one opened.
async fn pass(steps: &mut Steps<'_>, owner: &str, settings: &Settings) -> Result<Done, Error> {
    let (mut seen, mut left, mut ended, mut failed) = (0_u32, 0_u32, 0, Vec::new());
    let mut moved = 0_u64;
    let advance = async |handler: &mut Handler<'_>| advance(handler).await;
    while settings.may_advance && moved < 2 && steps.active() {
        match steps.on(CATALOG, advance).await {
            Ok(Advanced::Nothing) => break,
            Ok(Advanced::Opened | Advanced::Closed(_)) => moved += 1,
            // The scopes have their turn all the same, and an operator sees that it did not work.
            Err(Error::Database | Error::Handler | Error::State) => {
                failed.push(Failed {
                    item: "extension-request".into(),
                    code: Some("request-not-advanced".into()),
                });
                break;
            }
            Err(error) => return Err(error),
        }
    }
    while steps.active() && steps.elapsed() < STARTING {
        let taken = RefCell::new(None);
        let turn = async |handler: &mut Handler<'_>| turn(handler, owner, settings, &taken).await;
        let turned = match (steps.on(CATALOG, turn).await, taken.into_inner()) {
            (Ok(turned), _) => turned,
            // The next pass takes another, and an operator sees which one this was.
            (Err(Error::Database | Error::Handler | Error::State), Some(scope)) => {
                let item = format!("{}/{}", scope.batch, scope.id);
                let leave = async |handler: &mut Handler<'_>| {
                    hindered(handler, owner, settings, &scope).await
                };
                ended += u64::from(steps.on(CATALOG, leave).await?);
                seen += 1;
                failed.push(Failed {
                    item,
                    code: Some("scope-not-advanced".into()),
                });
                break;
            }
            (Err(error), _) => return Err(error),
        };
        let Some(turned) = turned else {
            break;
        };
        if turned.is_left {
            // It took nothing of the turn: a batch of such scopes keeps no other one waiting.
            left += 1;
            continue;
        }
        seen += 1;
        ended += u64::from(turned.has_ended);
        if !has_another(&turned.budget, seen) {
            break;
        }
    }
    let ran = moved + u64::from(seen) + u64::from(left);
    let pass = JobPass::Ran {
        due: ran,
        ran,
        acted: moved + ended,
    };
    Ok(Done {
        failed,
        ..pass.into()
    })
}

/// A scope of a batch that this transaction has.
#[derive(Debug, Clone)]
struct Scope {
    batch: String,
    id: String,
    run: Option<String>,
    budget: Value,
    context: Value,
    /// What is synced.
    scope: Value,
    attempts: i32,
    is_queued: bool,
    since: Option<String>,
    /// The units as the operator confirmed them.
    confirmed: Value,
}

struct Turned {
    budget: Value,
    has_ended: bool,
    /// Whether somebody else is starting it.
    is_left: bool,
}

/// What came of a scope that had no run.
enum Begun {
    Open,
    Ended,
    Left,
}

/// `claimNext` and `processClaim` in one transaction, so a scope has always told its batch how it
/// stands, and a worker that dies leaves it as it was. An operator who stops the batch, or takes up one
/// with the same sets, comes before the turn or after it.
async fn turn(
    handler: &mut Handler<'_>,
    owner: &str,
    settings: &Settings,
    taken: &RefCell<Option<Scope>>,
) -> Result<Option<Turned>, Error> {
    let scope = match queued(handler, settings).await? {
        Some(scope) => scope,
        None => match unseen(handler, owner, settings).await? {
            Some(scope) => scope,
            None => return Ok(None),
        },
    };
    taken.replace(Some(scope.clone()));
    let begun = match &scope.run {
        Some(run) => {
            let end = observed(handler, run, &scope.context).await?;
            end_as(handler, &scope, end).await?
        }
        None => begin(handler, owner, settings, &scope).await?,
    };
    Ok(Some(Turned {
        budget: scope.budget,
        has_ended: matches!(begun, Begun::Ended),
        is_left: matches!(begun, Begun::Left),
    }))
}

/// What a turn takes before a scope: the ledger of what is paid for, and the batch. Everybody takes them
/// in this order, and the scope last.
async fn hold(handler: &Handler<'_>, settings: &Settings, batch: &str) -> Result<(), Error> {
    paid::hold(handler, settings).await?;
    handler.rows(HOLD, &[&batch]).await.map(drop)
}

/// The running scope whose turn it is to be looked at.
async fn unseen(
    handler: &Handler<'_>,
    owner: &str,
    settings: &Settings,
) -> Result<Option<Scope>, Error> {
    for row in handler.rows(UNSEEN, &[]).await? {
        let (batch, id): (String, String) = (at(&row, 0)?, at(&row, 1)?);
        hold(handler, settings, &batch).await?;
        if let Some(scope) = read(&handler.rows(LOOK, &[&owner, &batch, &id]).await?)? {
            return Ok(Some(scope));
        }
    }
    Ok(None)
}

/// The first queued scope whose providers have room, and whose batch may go on.
async fn queued(handler: &Handler<'_>, settings: &Settings) -> Result<Option<Scope>, Error> {
    let candidates = handler.rows(QUEUED, &[]).await?;
    if candidates.is_empty() {
        return Ok(None);
    }
    let mut active = HashMap::<String, i64>::new();
    for row in handler.rows(ACTIVE, &[]).await? {
        active.insert(at(&row, 0)?, at(&row, 1)?);
    }
    let mut batches = candidates
        .iter()
        .map(|row| at(row, 0))
        .collect::<Result<Vec<String>, _>>()?;
    batches.sort_unstable();
    batches.dedup();
    let failed = handler.rows(FAILED, &[&batches]).await?;
    let failed = failed
        .iter()
        .map(|row| Ok((at(row, 0)?, at(row, 1)?, at(row, 2)?)))
        .collect::<Result<Vec<Failure>, Error>>()?;
    let failures = failures(&failed);
    for row in &candidates {
        let budget: Value = at(row, 3)?;
        let Some(budget) = Budget::read(&budget) else {
            continue;
        };
        let providers: Vec<String> = at(row, 2)?;
        let (batch, id): (String, String) = (at(row, 0)?, at(row, 1)?);
        let has_failed = failures.get(batch.as_str()).copied();
        if !budget.has_room(&providers, &active)
            || has_failed.is_some_and(|failed| budget.is_spent(failed))
        {
            continue;
        }
        hold(handler, settings, &batch).await?;
        if let Some(scope) = read(&handler.rows(TAKE, &[&batch, &id]).await?)? {
            return Ok(Some(scope));
        }
    }
    Ok(None)
}

fn read(rows: &[tokio_postgres::Row]) -> Result<Option<Scope>, Error> {
    let Some(row) = rows.first() else {
        return Ok(None);
    };
    Ok(Some(Scope {
        batch: at(row, 0)?,
        id: at(row, 1)?,
        run: at(row, 2)?,
        budget: at(row, 3)?,
        context: at(row, 4)?,
        scope: at::<Option<Value>>(row, 5)?.unwrap_or_default(),
        attempts: at(row, 6)?,
        is_queued: at(row, 7)?,
        since: at(row, 8)?,
        confirmed: at::<Option<Value>>(row, 9)?.unwrap_or_default(),
    }))
}

/// Starts a scope that has no run.
async fn begin(
    handler: &mut Handler<'_>,
    owner: &str,
    settings: &Settings,
    scope: &Scope,
) -> Result<Begun, Error> {
    // A dead worker's scope is on the attempt it had begun.
    let attempt = scope.attempts + i32::from(scope.is_queued);
    let asked = Start {
        scope: &scope.scope,
        context: &scope.context,
        since: scope.since.as_deref(),
        dispatch: Some(&js::stringify(&json!([scope.batch, scope.id, attempt]))),
        purse: Some(Purse {
            batch: &scope.batch,
            budget: &scope.budget,
            confirmed: &scope.confirmed,
        }),
    };
    match start(handler, settings, &asked).await? {
        Started::Run(run) => {
            started(handler, scope, Some(&run)).await?;
            let end = observed(handler, &run, &scope.context).await?;
            end_as(handler, scope, end).await
        }
        Started::Refused(words) => {
            started(handler, scope, None).await?;
            finish(
                handler,
                &scope.batch,
                &scope.id,
                "failed",
                Some(&safe(&words)),
            )
            .await?;
            Ok(Begun::Ended)
        }
        Started::Later => {
            let binds = (&scope.batch, &scope.id, &owner, 0_i32);
            handler
                .run(LEAVE, &[binds.0, binds.1, binds.2, &binds.3])
                .await?;
            Ok(Begun::Left)
        }
        // A batch has a limit, if only of none, and tells nothing of the account.
        Started::NeedsLimit | Started::Elsewhere => Err(Error::State),
    }
}

async fn started(handler: &Handler<'_>, scope: &Scope, run: Option<&str>) -> Result<(), Error> {
    if handler
        .run(STARTED, &[&scope.batch, &scope.id, &run])
        .await?
        != 1
    {
        return Err(Error::State);
    }
    handler.run(RUNNING, &[&scope.batch]).await.map(drop)
}

/// Leaves a scope whose turn the database did not take, and whether it has failed with that. It had
/// its attempts if it never started; one whose run goes on is only looked at again. What somebody else
/// has made of it since stays.
async fn hindered(
    handler: &mut Handler<'_>,
    owner: &str,
    settings: &Settings,
    scope: &Scope,
) -> Result<bool, Error> {
    hold(handler, settings, &scope.batch).await?;
    let stands: [&(dyn tokio_postgres::types::ToSql + Sync); 4] =
        [&scope.batch, &scope.id, &scope.attempts, &scope.run];
    if handler.rows(STANDS, &stands).await?.is_empty() {
        return Ok(false);
    }
    let is_new = scope.run.is_none();
    if is_new && scope.attempts + 1 >= ATTEMPTS {
        started(handler, scope, None).await?;
        finish(
            handler,
            &scope.batch,
            &scope.id,
            "failed",
            Some(NOT_ADVANCED),
        )
        .await?;
        return Ok(true);
    }
    handler
        .run(
            LEAVE,
            &[&scope.batch, &scope.id, &owner, &i32::from(is_new)],
        )
        .await?;
    Ok(false)
}

/// Ends a scope once its run has ended.
async fn end_as(handler: &mut Handler<'_>, scope: &Scope, end: Observed) -> Result<Begun, Error> {
    let (state, words) = match end {
        Observed::Open => return Ok(Begun::Open),
        Observed::Completed => ("completed", None),
        Observed::Failed(words) => ("failed", Some(words)),
    };
    finish(handler, &scope.batch, &scope.id, state, words.as_deref()).await?;
    Ok(Begun::Ended)
}

enum Observed {
    Open,
    Completed,
    Failed(String),
}

/// `getCatalogSyncRun`, and what the worker makes of its status.
async fn observed(db: &impl Reads, run: &str, context: &Value) -> Result<Observed, Error> {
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
    let keys = [run, tenant, account, user, CANCELLED];
    let [run_, tenant_, account_, user_, cancelled_] = &keys;
    let binds = texts([run_, tenant_, account_, user_, cancelled_]);
    let rows = db.read(LINKED_RUN_SQL, &binds).await?;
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

/// `recordTerminal`, for who has the batch and the scope.
async fn finish(
    handler: &mut Handler<'_>,
    batch: &str,
    scope: &str,
    state: &str,
    words: Option<&str>,
) -> Result<(), Error> {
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
