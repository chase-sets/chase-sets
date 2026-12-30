//! The start of a scope: it is planned again, and what it comes to is asked for as imports.
//! `source-observation-catalog-sync-run-runtime.ts` and `enqueueIntegrationJob`.
use super::{Observed, Settings, observed};
use chase_sets_catalog_integration_jobs_runner::{
    job::{self, RETIRED, Told},
    postgres::{Stand, counted, keep, versions},
    profile::{self, Stored},
    run::{self, Selected},
    sync,
};
use chase_sets_catalog_sync_scope_planner::{
    Unplanned, game, mapping::Mapping, plan, scope::ReferenceKind,
};
use chase_sets_platform_runtime::{DURABLE_JOB_STORE_SOURCE, durable_job_event_notice};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, append::now, lane::Halt},
};
use serde_json::{Value, json};
use tokio_postgres::{Row, types::FromSql};

const CHANNEL: &str = "catalog_source_observation_durable_job_events";

/// `listAcceptedProviderScopeMappingsByScopeRecord`
const MAPPINGS: &str =
    "SELECT provider_key, unit_key, product_line_id, series_id, set_id, set_name,
            language_coordinates, mapping_id,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),
            disposition, disposition_reason
     FROM catalog_provider_scope_mappings
     WHERE scope_record_id = $1 AND review_status IN ('accepted', 'auto-accepted')
     ORDER BY provider_key ASC, unit_key ASC, set_name ASC NULLS LAST, set_id ASC NULLS LAST";
/// Takes the lease of a choice to import again, if nobody has it, until this transaction ends. A
/// worker of the incumbent that had it and was slow then writes nothing more.
const TAKE: &str =
    "INSERT INTO catalog_sync_fanout_leases AS lease (lease_key, holder_id, expires_at)
     VALUES ($1, 'native', clock_timestamp() + interval '30 seconds')
     ON CONFLICT (lease_key) DO UPDATE
     SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp()";
const RELEASE: &str = "DELETE FROM catalog_sync_fanout_leases WHERE lease_key = $1";
/// `findReusableCatalogSyncRun`, but for how the runs stand.
const RUNS: &str = "SELECT job_id FROM (
         SELECT job_id, payload, updated_at, created_at
         FROM catalog_source_observation_integration_durable_jobs
         WHERE job_kind = 'catalog-sync-scope'
           AND event_context->>'tenantId' = $1
           AND event_context->'audit'->>'forAccountId' = $2
           AND event_context->'audit'->>'performedByUserId' = $3
         ORDER BY updated_at DESC, created_at DESC, job_id ASC
         LIMIT 50) AS run
     WHERE payload->>'idempotencyKey' = $4
     ORDER BY updated_at DESC, created_at DESC, job_id ASC";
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
                        AND job.event_context->'audit'->>'performedByUserId' = $3, false) AS is_own,",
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
/// Holds an import while its scope is told of it. One that fails meanwhile waits, and then finds
/// what the scope says of it.
const HOLD: &str = import!(
    " NULL
     FROM catalog_source_observation_integration_durable_jobs AS job
     WHERE job.job_id = $4 AND job.status IN ('queued', 'running')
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

/// A scope whose turn it is to start.
pub(super) struct Start<'a> {
    pub scope: &'a Value,
    /// Who confirmed the batch.
    pub context: &'a Value,
    /// When the operator chose to import again.
    pub since: Option<&'a str>,
}

pub(super) enum Started {
    /// The run that now sees to it.
    Run(String),
    Refused(String),
    /// Not now: someone else starts it, or it is not served here.
    Later,
}

/// `enqueueCatalogSyncRun`, all of it in one transaction.
pub(super) async fn start(
    handler: &mut Handler<'_>,
    settings: &Settings,
    start: &Start<'_>,
) -> Result<Started, Error> {
    let stored = match versions(handler, "").await {
        Ok(stored) => stored,
        Err(Halt::Fail(words)) => return Ok(Started::Refused(words)),
        Err(Halt::Error(error)) => return Err(error),
        Err(_) => return Err(Error::State),
    };
    let Some(mappings) = mappings(handler, start.scope).await? else {
        return Ok(Started::Later);
    };
    let profiles: Vec<_> = stored.iter().map(run::planned).collect();
    let plan = match plan(start.scope, &mappings, &profiles) {
        Ok(plan) => plan,
        Err(Unplanned::Refused(words)) => return Ok(Started::Refused(words.into())),
        Err(Unplanned::Asks(_)) => return Ok(Started::Later),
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
    if units.iter().any(Selected::is_for_the_browser) {
        return Ok(Started::Later);
    }

    let key = run::key(start.context, &plan["scope"], &units, start.since);
    let lease = format!("catalog-fanout:{key}");
    if start.since.is_some() && handler.run(TAKE, &[&lease]).await? == 0 {
        return Ok(Started::Later);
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
    let run = match fan.reusable(handler).await? {
        Some(run) => run,
        None => fan.out(handler).await?,
    };
    if start.since.is_some() {
        handler.run(RELEASE, &[&lease]).await?;
    }
    Ok(Started::Run(run))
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

/// The accepted mappings of a scope. None if one gives a set's products at the marketplace, whose
/// coordinates are not read here yet.
async fn mappings(handler: &Handler<'_>, scope: &Value) -> Result<Option<Vec<Mapping>>, Error> {
    let reference = |member: &str| scope["reference"][member].as_str().unwrap_or_default();
    let record = js::trim(reference("scopeRecordId"));
    let is_set = ["set", "expansion"].contains(&reference("kind"));
    let mut mappings = Vec::new();
    for row in handler.rows(MAPPINGS, &[&record]).await? {
        let said = |of: Option<String>| {
            let of = of.map(|text| js::trim(&text).to_owned());
            of.filter(|text| !text.is_empty())
        };
        let unit: String = at(&row, 1)?;
        let asks_for_products = game::asks_for_products(&unit, ReferenceKind::Set);
        if is_set && asks_for_products {
            return Ok(None);
        }
        let set_name: Option<String> = at(&row, 5)?;
        let set_name = match asks_for_products {
            // As the marketplace writes it.
            true => set_name.filter(|name| !name.is_empty()),
            false => said(set_name),
        };
        let language: Option<Value> = at(&row, 6)?;
        let language = language.and_then(|of| of["languageCode"].as_str().map(str::to_owned));
        mappings.push(Mapping {
            scope_record_id: record.to_owned(),
            provider_key: js::trim(at(&row, 0)?).to_lowercase(),
            unit_key: js::trim(&unit).to_owned(),
            product_line_id: said(at(&row, 2)?),
            series_id: said(at(&row, 3)?),
            set_id: said(at(&row, 4)?),
            set_name,
            language_code: said(language).map(|code| code.to_lowercase()),
            mapping_id: at(&row, 7)?,
            mapping_version: at(&row, 8)?,
            disposition: at(&row, 9)?,
            disposition_reason: at(&row, 10)?,
            sealed_coordinates: None,
        });
    }
    Ok(Some(mappings))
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
        })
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
    fn link(&self, unit: &Selected) -> Value {
        match self {
            Self::Settled(import) => unit.link(Some(&import.id), "reused-settled-child-job", None),
            Self::UnderWay(import) => unit.link(Some(&import.id), "reused-active-child-job", None),
            Self::New(id) => unit.link(Some(id), "attached-to-child-payload", None),
            Self::Refused(words) => unit.link(None, "child-enqueue-failed", Some(words)),
        }
    }

    /// How the scope keeps it: `recordCatalogScopeSyncStateForRun`.
    fn stand<'a>(&'a self, run: &'a str, at: &'a str) -> Stand<'a> {
        let (state, status) = match self {
            Self::Settled(_) => ("settled", "completed"),
            Self::UnderWay(import) if import.status == "running" => ("running", "running"),
            Self::UnderWay(_) => ("pending", "reused-active-job"),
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
    /// A run of the same that has not ended.
    async fn reusable(&self, handler: &Handler<'_>) -> Result<Option<String>, Error> {
        let [tenant, account, user] = &self.asks;
        for row in handler
            .rows(RUNS, &[tenant, account, user, &self.key])
            .await?
        {
            let run: String = at(&row, 0)?;
            if let Observed::Open = observed(handler, &run, self.start.context).await? {
                return Ok(Some(run));
            }
        }
        Ok(None)
    }

    /// `fanout`
    async fn out(&self, handler: &Handler<'_>) -> Result<String, Error> {
        let scope = &self.plan["scope"];
        let record = scope["reference"]["scopeRecordId"]
            .as_str()
            .unwrap_or_default();
        let holds_conflicts = self.units.iter().any(Selected::is_free_to_repeat)
            && at(
                handler
                    .rows(CONFLICTS, &[&record])
                    .await?
                    .first()
                    .ok_or(Error::State)?,
                0,
            )?;
        let mut settled = Vec::with_capacity(self.units.len());
        for unit in self.units {
            settled.push(self.settled(handler, unit, holds_conflicts).await?);
        }

        let id = handler.mint("job").await?;
        let payload = json!({
            "runVersion": "catalog-sync-run-v1",
            "idempotencyKey": self.key,
            "scope": scope,
            "selectedUnits": self.units.iter().map(|unit| &unit.value).collect::<Vec<_>>(),
            "preview": self.plan,
        });
        let begun = run::progress(0, self.units.len(), None, "processing");
        self.enqueue(handler, &id, "catalog-sync-scope", &payload, &begun)
            .await?;

        let mut asked = Vec::with_capacity(self.units.len());
        for (unit, settled) in self.units.iter().zip(settled) {
            asked.push(match settled {
                Some(import) => Asked::Settled(import),
                None => match self.import(handler, unit, &id).await {
                    Ok(asked) => asked,
                    Err(Halt::Fail(words)) => Asked::Refused(words),
                    Err(Halt::Error(error)) => return Err(error),
                    Err(_) => return Err(Error::State),
                },
            });
        }
        let links = self.units.iter().zip(&asked);
        let links: Vec<_> = links.map(|(unit, asked)| asked.link(unit)).collect();
        let (status, progress, words) = run::ended(&links, self.units.len());
        let result = json!({ "childJobs": links });
        handler
            .run(COMPLETE, &[&id, &status, &progress, &result, &words])
            .await?;

        let now = now()?;
        for (unit, asked) in self.units.iter().zip(&asked) {
            let unit = sync::unit(&payload, &unit.scope).ok_or(Error::State)?;
            keep(handler, &unit, &asked.stand(&id, &now)).await?;
        }
        Ok(id)
    }

    /// `resolveCatalogScopeSyncFastForwardJobId`
    async fn settled(
        &self,
        handler: &Handler<'_>,
        unit: &Selected,
        holds_conflicts: bool,
    ) -> Result<Option<Import>, Error> {
        if !unit.may_be_skipped(holds_conflicts) {
            return Ok(None);
        }
        let [tenant, account, user] = &self.asks;
        let keys = unit.keys(&self.plan["scope"]);
        let (provider, key, since) = (unit.provider(), unit.unit(), self.start.since);
        let binds: [&(dyn tokio_postgres::types::ToSql + Sync); 7] =
            [tenant, account, user, &keys, &provider, &key, &since];
        let rows = handler.rows(SETTLED, &binds).await?;
        let Some(row) = rows.first() else {
            return Ok(None);
        };
        let is_settled = unit.is_settled(at(row, 7)?, &at(row, 8)?);
        is_settled.then(|| Import::read(row)).transpose()
    }

    /// `enqueueIntegrationJob`. `Halt::Fail` is why the unit is refused.
    async fn import(
        &self,
        handler: &Handler<'_>,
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
        for row in handler.rows(ACTIVE, &[tenant, account, user]).await? {
            let import = Import::read(&row)?;
            if !import.is_own || !run::is_same_import(&at(&row, 7)?, scope, &snapshot) {
                continue;
            }
            // Gone if it ended a moment ago: then a new one is asked for.
            let held = handler
                .rows(HOLD, &[tenant, account, user, &import.id])
                .await?;
            if let Some(row) = held.first() {
                return Ok(Asked::UnderWay(Import::read(row)?));
            }
            break;
        }

        let id = handler.mint("job").await?;
        let payload = run::payload(scope, run, &snapshot);
        let begun = job::progress((0, 0), None, None, "queued");
        self.enqueue(handler, &id, "import", &payload, &begun)
            .await?;
        Ok(Asked::New(id))
    }

    /// The durable job store's `enqueue`: the job, its first event and the notice of it.
    async fn enqueue(
        &self,
        handler: &Handler<'_>,
        id: &str,
        kind: &str,
        payload: &Value,
        progress: &Value,
    ) -> Result<(), Error> {
        let binds: [&(dyn tokio_postgres::types::ToSql + Sync); 5] =
            [&id, &kind, payload, progress, self.start.context];
        let rows = handler.rows(JOB, &binds).await?;
        let created: String = at(rows.first().ok_or(Error::State)?, 0)?;
        let mut snapshot = if kind == "import" {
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
        handler.run(EVENT, &[&id, &snapshot]).await?;
        let notice = durable_job_event_notice(DURABLE_JOB_STORE_SOURCE, id, 1, &now()?);
        let notice = notice.ok_or(Error::State)?;
        handler.rows(NOTIFY, &[&CHANNEL, &notice]).await.map(drop)
    }
}

pub(super) fn at<'a, T: FromSql<'a>>(row: &'a Row, column: usize) -> Result<T, Error> {
    row.try_get(column).map_err(|_| Error::State)
}
