//! The start of a scope: it is planned again, and what it comes to is asked for as imports.
//! `source-observation-catalog-sync-run-runtime.ts` and `enqueueIntegrationJob`.
use super::{
    CANCELLED, Observed, Settings, observed,
    paid::{self, Purse},
    planned::planned,
    requests::{self, Wanted},
};
use chase_sets_catalog_integration_jobs_runner::{
    job::{self, RETIRED, Told},
    postgres::{Reads, Stand, Writes, counted, keep, texts, versions},
    profile::{self, Stored},
    run::{self, Selected},
    sync,
};
use chase_sets_catalog_sync_scope_planner::{game, scrydex::PROVIDER};
use chase_sets_platform_runtime::{DURABLE_JOB_STORE_SOURCE, durable_job_event_notice};
use chase_sets_projection_runner::postgres::{Error, append::now, lane::Halt};
use serde_json::{Value, json};
use std::ops::ControlFlow;
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql, Type},
};

const CHANNEL: &str = "catalog_source_observation_durable_job_events";

/// Takes the lease of a start that takes turns with others, if nobody has it, until this transaction
/// ends. A worker of the incumbent that had it and was slow then writes nothing more.
const TAKE: &str =
    "INSERT INTO catalog_sync_fanout_leases AS lease (lease_key, holder_id, expires_at)
     VALUES ($1, 'native', clock_timestamp() + interval '30 seconds')
     ON CONFLICT (lease_key) DO UPDATE
     SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp()";
const RELEASE: &str = "DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1";
/// `findReusableCatalogSyncRun`, but for how the runs stand.
const RUNS: &str = "SELECT job_id, has_imports FROM (
         SELECT job_id, payload, updated_at, created_at,
                coalesce(jsonb_array_length(result->'childJobs'), 0) > 0 AS has_imports
         FROM catalog_source_observation_integration_durable_jobs
         WHERE job_kind = 'catalog-sync-scope'
           AND event_context->>'tenantId' = $1
           AND event_context->'audit'->>'forAccountId' = $2
           AND event_context->'audit'->>'performedByUserId' = $3
         ORDER BY updated_at DESC, created_at DESC, job_id ASC
         LIMIT 50) AS run
     WHERE payload->>'idempotencyKey' = $4
     ORDER BY updated_at DESC, created_at DESC, job_id ASC";
/// `findReusableCatalogSyncRun` of one start of a batch, whether it has ended or not. Without
/// imports it was left by a worker that died, and is gone on with.
const DISPATCHED: &str = "SELECT job_id,
         coalesce(jsonb_array_length(result->'childJobs'), 0) > 0,
         coalesce(event_context->>'tenantId' = $1
             AND event_context->'audit'->>'forAccountId' = $2
             AND event_context->'audit'->>'performedByUserId' = $3, false)
     FROM catalog_source_observation_integration_durable_jobs
     WHERE job_kind = 'catalog-sync-scope' AND payload->>'idempotencyKey' = $4
     ORDER BY created_at DESC
     LIMIT 1";
/// `getCatalogScopeRecord`
const RECORD: &str = "SELECT lifecycle_status, scope_kind, product_domain
     FROM catalog_scope_records WHERE scope_record_id = $1";
const HELD_RECORD: &str = "SELECT lifecycle_status, scope_kind, product_domain
     FROM catalog_scope_records WHERE scope_record_id = $1 FOR SHARE";
/// `catalogScopesHoldConflictedMergeCandidates`
const CONFLICTS: &str = "SELECT EXISTS (SELECT FROM catalog_merge_candidates
     WHERE scope_record_id = $1 AND status = 'has-conflicts')";

/// An import as far as its scope is told of it. `$1` to `$3` are whose run asks.
macro_rules! import {
    ($from:literal) => {
        concat!(
            "SELECT job.job_id, job.status, job.result, job.error_message,
                    to_char(job.started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                    to_char(job.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'),
                    coalesce(job.event_context->>'tenantId' = $1
                        AND job.event_context->'audit'->>'forAccountId' = $2
                        AND job.event_context->'audit'->>'performedByUserId' = $3, false) AS is_own,
                    job.payload->>'syncRunId',",
            $from
        )
    };
}
/// `readCatalogScopeSyncUnitState`, with its import unless that is gone, has not completed or was
/// asked for before `$7`.
const SETTLED: &str = import!(
    " state.state, state.child_execution_scope
     FROM (SELECT state, child_execution_scope, last_job_id
           FROM catalog_scope_sync_state
           WHERE scope_key = ANY($4) AND provider_key = $5 AND unit_key = $6
           ORDER BY updated_at DESC
           LIMIT 1) AS state
     JOIN catalog_source_observation_integration_durable_jobs AS job
       ON job.job_id = state.last_job_id AND job.status = 'completed'
      AND ($7::text IS NULL
           OR date_trunc('milliseconds', job.created_at) >= $7::text::timestamptz)"
);
/// The imports of `listActive` that `integrationJobOperatorStatus` calls queued or running.
const ACTIVE: &str = import!(
    " job.payload
     FROM (SELECT *
           FROM catalog_source_observation_integration_durable_jobs
           WHERE status IN ('queued', 'running') AND job_kind = 'import'
           ORDER BY created_at ASC
           LIMIT 50) AS job
     WHERE job.status = 'queued' AND job.progress->>'phase' = 'queued'
        OR job.status = 'running' AND job.claimed_until > now()
           AND coalesce(job.progress->>'phase', '') NOT IN ('completed', 'failed')
     ORDER BY job.created_at ASC"
);
/// Holds an import while its scope is told of it. One that ends meanwhile waits, and then finds
/// what the scope says of it.
const HOLD: &str = import!(
    " NULL
     FROM catalog_source_observation_integration_durable_jobs AS job
     WHERE job.job_id = $4
     FOR SHARE"
);
/// The durable job store's `enqueue` and `appendEvent`. Lanes take the oldest job first, so each has
/// a time of its own.
const JOB: &str = "INSERT INTO catalog_source_observation_integration_durable_jobs (
         job_id, job_kind, status, payload, progress, event_context, created_at, updated_at
     ) SELECT $1, $2, 'queued', $3::jsonb, $4::jsonb, $5::jsonb, asked.at, asked.at
     FROM clock_timestamp() AS asked(at)
     RETURNING to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')";
const EVENT: &str = "INSERT INTO catalog_source_observation_integration_job_events (
         job_id, sequence, event_name, snapshot, created_at
     ) SELECT job_id, 1, 'status', $2::jsonb, created_at
     FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1";
const NOTIFY: &str = "SELECT pg_notify($1, $2)";
/// `completeCatalogSyncRunFanout`
const COMPLETE: &str = "UPDATE catalog_source_observation_integration_durable_jobs
     SET status = $2, progress = $3, result = $4, error_message = $5,
         completed_at = ended.at, updated_at = ended.at
     FROM clock_timestamp() AS ended(at)
     WHERE job_id = $1 AND job_kind = 'catalog-sync-scope'";

/// A scope that is to start: one of a batch whose turn it is, or one that an operator starts.
pub struct Start<'a> {
    pub scope: &'a Value,
    /// Who confirmed the batch, or asks for the scope.
    pub context: &'a Value,
    /// When the operator chose to import again.
    pub since: Option<&'a str>,
    /// Which start of the scope this is: its batch, record and attempt. None without a batch.
    pub(super) dispatch: Option<&'a str>,
    /// What its batch may ask of a provider whose requests are paid for. Without a batch nobody has
    /// set a limit, so a scope that needs one is refused.
    pub(super) purse: Option<Purse<'a>>,
}

impl<'a> Start<'a> {
    /// By itself, for an operator.
    pub fn alone(scope: &'a Value, context: &'a Value, since: Option<&'a str>) -> Self {
        Self {
            scope,
            context,
            since,
            dispatch: None,
            purse: None,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Started {
    /// The run that now sees to it.
    Run(String),
    Refused(String),
    /// It would ask a provider whose requests are paid for, and nobody set a limit.
    NeedsLimit,
    /// A provider whose requests are paid for is in the plan, and by itself a run tells what the account
    /// has left there. Nobody is asked for that here, so nothing that was stored may stay.
    Elsewhere,
    /// Not now: someone else starts it.
    Later,
}

/// `enqueueCatalogSyncRun`, all of it in one transaction.
pub async fn start(
    handler: &impl Writes,
    settings: &Settings,
    start: &Start<'_>,
) -> Result<Started, Error> {
    let stored = match versions(handler, "").await {
        Ok(stored) => stored,
        Err(Halt::Fail(words)) => return Ok(Started::Refused(words)),
        Err(Halt::Error(error)) => return Err(error),
        Err(_) => return Err(Error::State),
    };
    let plan = match planned(handler, &settings.environment, &stored, start.scope).await? {
        Ok(plan) => plan,
        Err(words) => return Ok(Started::Refused(words.into())),
    };
    if plan["startAllowed"] != true {
        let words = plan["blockers"][0]["message"].as_str();
        let words = words.unwrap_or("Required provider units are blocked.");
        return Ok(Started::Refused(format!(
            "Catalog sync scope is not ready to start: {words}"
        )));
    }
    let units = run::selected(&plan).map_err(|_| Error::State)?;
    if units.is_empty() {
        let words = "Catalog sync scope has no selected eligible provider units.";
        return Ok(Started::Refused(words.into()));
    }

    // The extension's answer is news each time, so each start asks for it and none joins another's.
    let asks_the_browser = units.iter().any(Selected::is_for_the_browser);
    let mut key = run::key(start.context, &plan["scope"], &units, start.since);
    if let Some(dispatch) = start.dispatch.filter(|_| asks_the_browser) {
        key = format!("{key}:{dispatch}");
    }
    let lease = format!("catalog-fanout:{key}");
    let takes_turns = asks_the_browser || start.since.is_some();
    if takes_turns && handler.change(TAKE, &texts([&lease])).await? == 0 {
        return Ok(Started::Later);
    }
    if asks_the_browser && !is_active(handler, &plan["scope"], false).await? {
        handler.change(RELEASE, &texts([&lease])).await?;
        let words = "Set-name discovery requires an active Catalog scope.";
        return Ok(Started::Refused(words.into()));
    }
    let fan = Fan {
        settings,
        stored: &stored,
        plan: &plan,
        units: &units,
        key: &key,
        start,
        asks: asker(start.context),
    };
    let found = match (asks_the_browser, start.dispatch) {
        (true, Some(_)) => fan.dispatched(handler).await?,
        _ => fan.reusable(handler, asks_the_browser).await?,
    };
    let run = match found {
        Some(ControlFlow::Break(run)) => Started::Run(run),
        Some(ControlFlow::Continue(begun)) => fan.out(handler, Some(begun)).await?,
        None => fan.out(handler, None).await?,
    };
    if takes_turns {
        handler.change(RELEASE, &texts([&lease])).await?;
    }
    Ok(run)
}

/// Whether the TypeScript asks a provider how its account stands to make this plan, which it does for
/// each unit of theirs whose requests it can name.
fn asks_an_account(plan: &Value) -> bool {
    let steps = |unit: &Value| {
        let steps = unit["estimate"]["transportSteps"].as_array();
        steps.is_some_and(|steps| !steps.is_empty())
    };
    let units = plan["units"].as_array();
    units.is_some_and(|units| {
        let mut units = units.iter();
        units.any(|unit| unit["providerKey"] == "scrydex" && steps(unit))
    })
}

/// Whose jobs a batch may see: `jobMatchesContext`.
fn asker(context: &Value) -> [&str; 3] {
    [
        "/tenantId",
        "/audit/forAccountId",
        "/audit/performedByUserId",
    ]
    .map(|at| {
        context
            .pointer(at)
            .and_then(Value::as_str)
            .unwrap_or_default()
    })
}

/// `isActiveExtensionScope`. A record that is `held` stays as it is until the transaction ends.
pub(super) async fn is_active(
    handler: &impl Writes,
    scope: &Value,
    held: bool,
) -> Result<bool, Error> {
    let said = |of: &Value| of.as_str().unwrap_or_default().to_owned();
    let reference = &scope["reference"];
    let record = said(&reference["scopeRecordId"]);
    let sql = if held { HELD_RECORD } else { RECORD };
    let rows = handler.read(sql, &texts([&record])).await?;
    let Some(row) = rows.first() else {
        return Ok(false);
    };
    let [status, kind, own]: [Option<String>; 3] = [at(row, 0)?, at(row, 1)?, at(row, 2)?];
    // A page names every set as an expansion, whichever of the two its record is.
    let is_set = |kind: &str| ["set", "expansion"].contains(&kind);
    let wanted = said(&reference["kind"]);
    let is_kind = |kind: String| kind == wanted || is_set(&kind) && is_set(&wanted);
    Ok(status.as_deref() == Some("active")
        && kind.is_some_and(is_kind)
        && game::domain(&own.unwrap_or_default()) == game::domain(&said(&scope["productDomain"])))
}

/// An import, as far as a scope is told of it.
struct Import {
    id: String,
    status: String,
    result: Option<Value>,
    error: Option<String>,
    started: Option<String>,
    completed: Option<String>,
    is_own: bool,
    /// The run it was asked for by.
    run: Option<String>,
}

impl Import {
    fn read(row: &Row) -> Result<Self, Error> {
        Ok(Self {
            id: at(row, 0)?,
            status: at(row, 1)?,
            result: at(row, 2)?,
            error: at(row, 3)?,
            started: at(row, 4)?,
            completed: at(row, 5)?,
            is_own: at(row, 6)?,
            run: at(row, 7)?,
        })
    }

    fn is_open(&self) -> bool {
        ["queued", "running"].contains(&self.status.as_str())
    }
}

/// What came of a unit.
enum Asked {
    Settled(Import),
    UnderWay(Import),
    New(String),
    Refused(String),
}

impl Asked {
    /// How the run tells of it.
    fn link(&self, unit: &Selected, run: &str) -> Value {
        const OWN: &str = "attached-to-child-payload";
        match self {
            Self::Settled(import) => unit.link(Some(&import.id), "reused-settled-child-job", None),
            Self::UnderWay(import) => {
                let is_own = import.run.as_deref() == Some(run);
                let state = if is_own {
                    OWN
                } else {
                    "reused-active-child-job"
                };
                unit.link(Some(&import.id), state, None)
            }
            Self::New(id) => unit.link(Some(id), OWN, None),
            Self::Refused(words) => unit.link(None, "child-enqueue-failed", Some(words)),
        }
    }

    /// How the scope keeps it: `recordCatalogScopeSyncStateForRun`.
    fn stand<'a>(&'a self, run: &'a str, at: &'a str) -> Stand<'a> {
        let (state, status) = match self {
            Self::Settled(_) => ("settled", "completed"),
            Self::UnderWay(import) => match import.status.as_str() {
                "running" => ("running", "running"),
                "queued" if import.run.as_deref() == Some(run) => ("pending", "queued"),
                "queued" => ("pending", "reused-active-job"),
                // A request of this run that was answered before a worker came back to it.
                "completed" => ("settled", "completed"),
                _ if import.error.as_deref() == Some(CANCELLED) => ("failed", "cancelled"),
                _ => ("failed", "failed"),
            },
            Self::New(_) => ("pending", "queued"),
            Self::Refused(_) => ("failed", "failed"),
        };
        let (job, import, words) = match self {
            Self::Settled(import) | Self::UnderWay(import) => {
                // Another operator's import says that it is done, and no more.
                (
                    Some(import.id.as_str()),
                    Some(import).filter(|of| of.is_own),
                    None,
                )
            }
            Self::New(id) => (Some(id.as_str()), None, None),
            Self::Refused(words) => (None, None, Some(words.as_str())),
        };
        Stand {
            state,
            run,
            job,
            status,
            counts: counted(import.and_then(|import| import.result.as_ref())),
            error: words.or(import.and_then(|import| import.error.as_deref())),
            started: import.and_then(|import| import.started.as_deref()),
            completed: import.and_then(|import| import.completed.as_deref()),
            at,
        }
    }
}

/// The import that a unit of a scope can do without another for, if it may be skipped at all:
/// `resolveCatalogScopeSyncFastForwardJobId`.
pub(super) async fn settled(
    db: &impl Reads,
    [tenant, account, user]: &[&str; 3],
    scope: &Value,
    (unit, holds_conflicts): (&Selected, bool),
    since: Option<&str>,
) -> Result<Option<Row>, Error> {
    if !unit.may_be_skipped(holds_conflicts) {
        return Ok(None);
    }
    let keys = unit.keys(scope);
    let (provider, key) = (unit.provider(), unit.unit());
    let binds: [(&(dyn ToSql + Sync), Type); 7] = [
        (tenant, Type::TEXT),
        (account, Type::TEXT),
        (user, Type::TEXT),
        (&keys, Type::TEXT_ARRAY),
        (&provider, Type::TEXT),
        (&key, Type::TEXT),
        (&since, Type::TEXT),
    ];
    let mut rows = db.read(SETTLED, &binds).await?;
    let Some(row) = rows.pop() else {
        return Ok(None);
    };
    let is_settled = unit.is_settled(at(&row, 8)?, &at(&row, 9)?);
    Ok(is_settled.then_some(row))
}

struct Fan<'a> {
    settings: &'a Settings,
    stored: &'a [Stored],
    plan: &'a Value,
    units: &'a [Selected],
    key: &'a str,
    start: &'a Start<'a>,
    asks: [&'a str; 3],
}

impl Fan<'_> {
    /// A run of the same that has not ended. One that is without the imports it began for is still to
    /// be gone on with, where the extension is asked.
    async fn reusable(
        &self,
        handler: &impl Writes,
        asks_the_browser: bool,
    ) -> Result<Option<ControlFlow<String, String>>, Error> {
        let [tenant, account, user] = &self.asks;
        for row in handler
            .read(RUNS, &texts([tenant, account, user, &self.key]))
            .await?
        {
            let run: String = at(&row, 0)?;
            if let Observed::Open = observed(handler, &run, self.start.context).await? {
                let has_imports: bool = at(&row, 1)?;
                return Ok(Some(match asks_the_browser && !has_imports {
                    true => ControlFlow::Continue(run),
                    false => ControlFlow::Break(run),
                }));
            }
        }
        Ok(None)
    }

    /// The run of this very start. One without imports is still to be gone on with.
    async fn dispatched(
        &self,
        handler: &impl Writes,
    ) -> Result<Option<ControlFlow<String, String>>, Error> {
        let [tenant, account, user] = &self.asks;
        let binds = texts([tenant, account, user, &self.key]);
        let rows = handler.read(DISPATCHED, &binds).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let (run, has_imports, is_own): (String, bool, bool) =
            (at(row, 0)?, at(row, 1)?, at(row, 2)?);
        let found = match has_imports {
            true => ControlFlow::Break(run),
            false => ControlFlow::Continue(run),
        };
        Ok(is_own.then_some(found))
    }

    /// `fanout`, for a run that a worker had begun if there is one.
    async fn out(&self, handler: &impl Writes, begun: Option<String>) -> Result<Started, Error> {
        let scope = &self.plan["scope"];
        let record = scope["reference"]["scopeRecordId"]
            .as_str()
            .unwrap_or_default();
        let holds_conflicts = self.units.iter().any(Selected::is_free_to_repeat)
            && at(
                handler
                    .read(CONFLICTS, &texts([&record]))
                    .await?
                    .first()
                    .ok_or(Error::State)?,
                0,
            )?;
        let mut settled = Vec::with_capacity(self.units.len());
        for unit in self.units {
            let import = self.settled(handler, unit, holds_conflicts).await?;
            // Before a run or an import exists, so that a refused scope leaves nothing behind.
            if self.start.purse.is_none() && import.is_none() && unit.is_paid() {
                return Ok(Started::NeedsLimit);
            }
            settled.push(import);
        }
        if self.start.purse.is_none() && asks_an_account(self.plan) {
            return Ok(Started::Elsewhere);
        }

        let mut payload = json!({
            "runVersion": "catalog-sync-run-v1",
            "idempotencyKey": self.key,
            "scope": scope,
            "selectedUnits": self.units.iter().map(|unit| &unit.value).collect::<Vec<_>>(),
            "preview": self.plan,
        });
        if let Some(purse) = &self.start.purse {
            payload["batchId"] = json!(purse.batch);
        }
        let id = match begun {
            Some(id) => id,
            None => {
                let id = handler.mint("job").await?;
                let begun = run::progress(0, self.units.len(), None, "processing");
                self.enqueue(handler, &id, "catalog-sync-scope", &payload, &begun)
                    .await?;
                id
            }
        };

        let mut asked = Vec::with_capacity(self.units.len());
        for (unit, settled) in self.units.iter().zip(settled) {
            asked.push(match settled {
                Some(import) => Asked::Settled(import),
                None => {
                    let asked = match unit.is_for_the_browser() {
                        true => self.request(handler, unit, &id).await,
                        false => self.import(handler, unit, &id).await,
                    };
                    match asked {
                        Ok(asked) => asked,
                        Err(Halt::Fail(words)) => Asked::Refused(words),
                        Err(Halt::Error(error)) => return Err(error),
                        Err(_) => return Err(Error::State),
                    }
                }
            });
        }
        let links = self.units.iter().zip(&asked);
        let links: Vec<_> = links.map(|(unit, asked)| asked.link(unit, &id)).collect();
        let (status, progress, words) = run::ended(&links, self.units.len());
        let result = json!({ "childJobs": links });
        let binds: [(&(dyn ToSql + Sync), Type); 5] = [
            (&id, Type::TEXT),
            (&status, Type::TEXT),
            (&progress, Type::JSONB),
            (&result, Type::JSONB),
            (&words, Type::TEXT),
        ];
        handler.change(COMPLETE, &binds).await?;

        let now = now()?;
        for (unit, asked) in self.units.iter().zip(&asked) {
            let unit = sync::unit(&payload, &unit.scope).ok_or(Error::State)?;
            keep(handler, &unit, &asked.stand(&id, &now)).await?;
        }
        Ok(Started::Run(id))
    }

    async fn settled(
        &self,
        handler: &impl Writes,
        unit: &Selected,
        holds_conflicts: bool,
    ) -> Result<Option<Import>, Error> {
        let scope = &self.plan["scope"];
        let since = self.start.since;
        let found = settled(handler, &self.asks, scope, (unit, holds_conflicts), since).await?;
        found.as_ref().map(Import::read).transpose()
    }

    /// `enqueueIntegrationJob`. `Halt::Fail` is why the unit is refused.
    async fn import(
        &self,
        handler: &impl Writes,
        unit: &Selected,
        run: &str,
    ) -> Result<Asked, Halt> {
        let scope = &unit.scope;
        if scope.is_tcgplayer() {
            return Err(Halt::Fail(RETIRED.into()));
        }
        let fail = |words: String| Halt::Fail(words);
        let imports = &self.settings.imports;
        let is_allowed = imports.allows_provider(scope.of("provider"));
        is_allowed.map_err(|refusal| fail(refusal.words))?;
        let chosen = profile::chosen(self.stored, scope, None).map_err(fail)?;
        let is_allowed = imports.allows(&chosen.version);
        is_allowed.map_err(|refusal| fail(refusal.words))?;
        let snapshot = run::snapshot(chosen).map_err(fail)?;

        let [tenant, account, user] = &self.asks;
        for row in handler
            .read(ACTIVE, &texts([tenant, account, user]))
            .await?
        {
            let import = Import::read(&row)?;
            if !import.is_own || !run::is_same_import(&at(&row, 8)?, scope, &snapshot) {
                continue;
            }
            // It may have ended a moment ago: then a new one is asked for.
            if let Some(held) = self.held(handler, &import.id).await?
                && held.is_open()
            {
                return Ok(Asked::UnderWay(held));
            }
            break;
        }

        // Without a batch no such unit gets here.
        if unit.provider().to_lowercase() == PROVIDER {
            let purse = self.start.purse.as_ref().ok_or(Error::State)?;
            let units = self.plan["units"].as_array().into_iter().flatten();
            let mut planned = units.filter(|of| of["unitKey"] == unit.value["unitKey"]);
            let planned = planned.next().ok_or(Error::State)?;
            let refusal = paid::refusal(handler, self.settings, purse, run, planned).await?;
            if let Some(words) = refusal {
                return Err(fail(words));
            }
        }
        let id = handler.mint("job").await?;
        let payload = run::payload(scope, run, &snapshot);
        let begun = job::progress((0, 0), None, None, "queued");
        self.enqueue(handler, &id, "import", &payload, &begun)
            .await?;
        Ok(Asked::New(id))
    }

    async fn held(&self, handler: &impl Writes, id: &str) -> Result<Option<Import>, Error> {
        let [tenant, account, user] = &self.asks;
        let rows = handler
            .read(HOLD, &texts([tenant, account, user, &id]))
            .await?;
        rows.first().map(Import::read).transpose()
    }

    /// `enqueueSetNames`: asks the operator's extension. `Halt::Fail` is why the unit is refused.
    async fn request(
        &self,
        handler: &impl Writes,
        unit: &Selected,
        run: &str,
    ) -> Result<Asked, Halt> {
        let (scope, wanted) = (&unit.scope, Wanted::of(&unit.scope));
        let fail = |words: String| Halt::Fail(words);
        let line = match wanted {
            Wanted::SetNames => game::set_names_line(unit.unit()),
            Wanted::Products => game::products_line(unit.unit()),
        };
        let is_of_line = |line: &u32| scope.of("productLineId") == Some(line.to_string().as_str());
        let Some(line) = line.filter(is_of_line).filter(|_| scope.is_tcgplayer()) else {
            return Err(fail("Set-name discovery is unavailable.".into()));
        };
        let chosen = profile::chosen(self.stored, scope, None).map_err(fail)?;
        let own = format!("profile:{}", chosen.version.version);
        let planned = scope.of("planningFingerprint").unwrap_or_default();
        let is_planned_with = match wanted {
            Wanted::SetNames => planned == own,
            Wanted::Products => planned.starts_with(&format!("{own}|mapping:")),
        };
        if !is_planned_with {
            return Err(fail("The operator extension profile changed.".into()));
        }
        // What stops the asking of a provider stops an import too, in the same words.
        let is_allowed = self.settings.imports.allows(&chosen.version);
        is_allowed.map_err(|refusal| fail(refusal.words))?;
        let snapshot = run::snapshot(chosen).map_err(fail)?;

        let key = requests::key(scope, &snapshot, self.start.context);
        requests::hold(handler, &key).await?;
        if let Some(id) = requests::linked(handler, wanted, run, unit.unit()).await? {
            let held = self.held(handler, &id).await?.ok_or(Error::State)?;
            return Ok(Asked::UnderWay(held));
        }
        if let Some(id) = requests::asked(handler, &key).await? {
            // It may have been answered a moment ago: then it is asked for anew.
            if let Some(held) = self.held(handler, &id).await?
                && held.is_open()
            {
                requests::link(handler, wanted, run, &id).await?;
                return Ok(Asked::UnderWay(held));
            }
        }
        let id = handler.mint("job").await?;
        let mut payload = run::payload(scope, run, &snapshot);
        if let Some(payload) = payload.as_object_mut() {
            payload.remove("reapplyProfileMode");
        }
        let begun = job::progress((0, 1), None, None, "queued");
        self.enqueue(handler, &id, wanted.kind(), &payload, &begun)
            .await?;
        let line = i32::try_from(line).map_err(|_| Error::State)?;
        requests::ask(handler, &id, &key, line).await?;
        requests::link(handler, wanted, run, &id).await?;
        Ok(Asked::New(id))
    }

    /// The durable job store's `enqueue`: the job, its first event and the notice of it.
    async fn enqueue(
        &self,
        handler: &impl Writes,
        id: &str,
        kind: &str,
        payload: &Value,
        progress: &Value,
    ) -> Result<(), Error> {
        let binds: [(&(dyn ToSql + Sync), Type); 5] = [
            (&id, Type::TEXT),
            (&kind, Type::TEXT),
            (payload, Type::JSONB),
            (progress, Type::JSONB),
            (self.start.context, Type::JSONB),
        ];
        let rows = handler.read(JOB, &binds).await?;
        let created: String = at(rows.first().ok_or(Error::State)?, 0)?;
        let mut snapshot = if kind != "catalog-sync-scope" {
            let told = Told {
                status: "queued",
                progress,
                result: None,
                message: None,
            };
            Value::from(job::snapshot(id, payload, &told))
        } else {
            json!({
                "jobId": id,
                "jobKind": kind,
                "status": "queued",
                "progress": progress,
                "result": null,
                "errorMessage": null,
            })
        };
        for (member, at) in [
            ("createdAt", Some(&created)),
            ("startedAt", None),
            ("completedAt", None),
            ("updatedAt", Some(&created)),
        ] {
            snapshot[member] = json!(at);
        }
        let binds: [(&(dyn ToSql + Sync), Type); 2] = [(&id, Type::TEXT), (&snapshot, Type::JSONB)];
        handler.change(EVENT, &binds).await?;
        told(handler, id, 1).await
    }
}

/// Tells those who wait for a job of its newest event.
pub(super) async fn told(handler: &impl Writes, id: &str, sequence: i32) -> Result<(), Error> {
    let notice = durable_job_event_notice(DURABLE_JOB_STORE_SOURCE, id, sequence, &now()?);
    let notice = notice.ok_or(Error::State)?;
    handler
        .read(NOTIFY, &texts([&CHANNEL, &notice]))
        .await
        .map(drop)
}

pub(super) fn at<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::State)
}
