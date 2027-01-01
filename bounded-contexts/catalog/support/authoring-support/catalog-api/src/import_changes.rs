//! What its operator does about an import: stops it, tries it again, or lets it go on after its
//! worker was lost. `source-observation-integration-job-runtime.ts` and, for what the browser
//! extension is asked for, `source-observation-set-name-requests.ts`.
//!
//! Each is one transaction that holds the job's row, so a worker's own change comes before it or
//! after it, and finds then that its claim is gone.

use crate::{
    Stop, import_unit,
    imports::{self, told_columns},
    jobs,
    keys::Open,
    queue::{Events, events},
    table::Row,
};
use chase_sets_api_mounts::{Answer, Caller, Failed, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, Type, now};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};
use std::borrow::Cow;

pub const CANCEL: &str = "/api/catalog/source-observations/integration-jobs/{jobId}/cancel";
pub const RETRY: &str = "/api/catalog/source-observations/integration-jobs/{jobId}/retry";
pub const RESUME: &str = "/api/catalog/source-observations/integration-jobs/{jobId}/resume";

/// What a batch's limit of credits keeps out of the other routes.
pub const NO_LIMIT: &str = "Scrydex spends credits, and a sync of one set has no credit limit. It only skips Scrydex units that are already imported. Preview a scope sync batch to import them, or leave them out here.";
pub const UNSUPPORTED: &str =
    "Integration job lifecycle command is not available for this job state.";
/// How a stored job says that its operator stopped it: there is no status for that.
pub const CANCELLED: &str = "Operator cancelled provider import job.";

const EVENTS: Events = events!(
    "catalog_source_observation_integration_job_events",
    "catalog_source_observation_durable_job_events"
);

const READ: &str = concat!(
    "SELECT ",
    told_columns!(),
    " FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1"
);
/// As an update holds it: what only refers to the job may still be stored.
const HELD: &str = concat!(
    "SELECT ",
    told_columns!(),
    " FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1 FOR NO KEY UPDATE"
);
const STOPPED: &str = concat!(
    "UPDATE catalog_source_observation_integration_durable_jobs SET status = 'failed', progress = $2::jsonb, error_message = $3, claim_owner_id = NULL, claimed_until = NULL, completed_at = now(), updated_at = now() WHERE job_id = $1 RETURNING ",
    told_columns!()
);
const WAITING: &str = concat!(
    "UPDATE catalog_source_observation_integration_durable_jobs SET status = 'queued', progress = $2::jsonb, result = COALESCE($3::jsonb, result), error_message = NULL, claim_owner_id = NULL, claimed_until = NULL, attempt_count = 0, next_eligible_at = now(), completed_at = NULL, updated_at = now() WHERE job_id = $1 RETURNING ",
    told_columns!()
);
const PARENT: &str = "SELECT payload FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1 AND job_kind = 'catalog-sync-scope'";
const KEEP_UNIT: &str = "INSERT INTO catalog_scope_sync_state AS unit SELECT * FROM jsonb_populate_record(NULL::catalog_scope_sync_state, $1::jsonb) ON CONFLICT (scope_key, provider_key, unit_key) DO UPDATE SET product_domain = EXCLUDED.product_domain, product_form = EXCLUDED.product_form, language_code = EXCLUDED.language_code, reference_kind = EXCLUDED.reference_kind, scope_record_id = EXCLUDED.scope_record_id, display_name = EXCLUDED.display_name, role = EXCLUDED.role, requirement = EXCLUDED.requirement, child_execution_scope = EXCLUDED.child_execution_scope, state = EXCLUDED.state, last_sync_run_id = EXCLUDED.last_sync_run_id, last_job_id = EXCLUDED.last_job_id, last_operator_status = EXCLUDED.last_operator_status, observed_count = COALESCE(EXCLUDED.observed_count, unit.observed_count), changed_count = COALESCE(EXCLUDED.changed_count, unit.changed_count), requested_count = COALESCE(EXCLUDED.requested_count, unit.requested_count), failed_count = COALESCE(EXCLUDED.failed_count, unit.failed_count), error_message = EXCLUDED.error_message, last_started_at = COALESCE(EXCLUDED.last_started_at, unit.last_started_at), last_completed_at = COALESCE(EXCLUDED.last_completed_at, unit.last_completed_at), updated_at = EXCLUDED.updated_at";

/// What the extension was asked for last, for one job.
const REQUEST: &str = "SELECT execution_key, closed_at IS NULL AS is_open FROM catalog_set_name_requests WHERE job_id = $1 ORDER BY generation DESC LIMIT 1 FOR UPDATE";
/// The parts of an answer that came before it was closed are kept without what they say.
const CLOSE_REQUEST: &str = "WITH closed AS (UPDATE catalog_set_name_requests SET closed_at = clock_timestamp() WHERE job_id = $1 AND closed_at IS NULL RETURNING request_id) UPDATE catalog_sealed_request_parts AS part SET post = NULL FROM closed WHERE part.request_id = closed.request_id AND part.post IS NOT NULL";
const STOPPED_REQUEST: &str = concat!(
    "UPDATE catalog_source_observation_integration_durable_jobs SET status = 'failed', progress = $2::jsonb, result = $3::jsonb, error_message = $4, started_at = COALESCE(started_at, now()), completed_at = now(), updated_at = now() WHERE job_id = $1 RETURNING ",
    told_columns!()
);
/// Two requests for the same thing are never open at once.
const SAME_REQUESTS: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const IS_ASKED: &str =
    "SELECT 1 FROM catalog_set_name_requests WHERE execution_key = $1 AND closed_at IS NULL";
const ASK_AGAIN: &str = "INSERT INTO catalog_set_name_requests (job_id, generation, execution_key, request_id, product_line_id) SELECT job_id, generation + 1, execution_key, gen_random_uuid(), product_line_id FROM catalog_set_name_requests WHERE job_id = $1 ORDER BY generation DESC LIMIT 1";
const KEEP_LINKED: &str = "UPDATE catalog_scope_sync_state SET (state, last_operator_status, error_message, observed_count, changed_count, requested_count, failed_count, last_started_at, last_completed_at, updated_at) = (SELECT state, last_operator_status, error_message, observed_count, changed_count, requested_count, failed_count, last_started_at, last_completed_at, updated_at FROM jsonb_populate_record(NULL::catalog_scope_sync_state, $2::jsonb)) WHERE last_job_id = $1";

/// Why nothing is done. Its caller reads no more than the code of it.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Refusal {
    Missing,
    Action,
    State,
    /// It would ask a provider whose requests are paid for.
    Paid,
}

impl Refusal {
    fn answer(self) -> Answer {
        let code = match self {
            Self::Missing => {
                return Answer::error(StatusCode::NOT_FOUND, "not_found", imports::NOT_FOUND);
            }
            Self::Action => "unsupported_action",
            Self::State => "unsupported_state",
            Self::Paid => {
                let code = "credit_limit_required";
                return Answer::error(StatusCode::CONFLICT, code, NO_LIMIT);
            }
        };
        Answer::error(StatusCode::CONFLICT, code, UNSUPPORTED)
    }
}

type Done = Result<Result<Value, Refusal>, Stop>;

/// An import of the caller's.
struct Job {
    kind: String,
    payload: Value,
    /// How far it has come. This too as stored.
    progress: Value,
    told: Value,
    is_unclaimed: bool,
}

impl Job {
    fn read(row: Option<Row>, caller: &Caller) -> Result<Result<Self, Refusal>, Failed> {
        let Some(row) = row else {
            return Ok(Err(Refusal::Missing));
        };
        if !jobs::is_theirs(&*jobs::read(&row["event_context"])?, caller) {
            return Ok(Err(Refusal::Missing));
        }
        let payload = jobs::read(&row["payload"]).map(Cow::into_owned)?;
        // So is the sync of a scope, which has no action.
        if payload["action"] != "import" {
            return Ok(Err(Refusal::Action));
        }
        Ok(Ok(Self {
            kind: row["job_kind"].as_str().ok_or_else(unread)?.to_owned(),
            payload,
            progress: jobs::read(&row["progress"]).map(Cow::into_owned)?,
            told: imports::told(&row, caller)?.ok_or_else(unread)?,
            is_unclaimed: row["is_unclaimed"] == true,
        }))
    }

    fn status(&self) -> &str {
        self.told["status"].as_str().unwrap_or_default()
    }

    fn is_open(&self) -> bool {
        ["queued", "running"].contains(&self.status())
    }

    fn is_cancelled(&self) -> bool {
        self.told["errorMessage"] == CANCELLED
    }

    /// Whether the browser extension does it, and not a worker.
    fn is_browser_s(&self) -> bool {
        ["extension-set-names", "extension-sealed-products"].contains(&self.kind.as_str())
    }

    /// Whether a worker once asked the provider for it that only a browser asks now.
    fn is_retired(&self) -> bool {
        let provider = self.payload["scope"]["provider"].as_str();
        js::trim(provider.unwrap_or_default()).to_lowercase() == "tcgplayer"
    }

    /// Whether its requests are paid for: `refusePaidRequeue`. Left to the workers again it would ask anew,
    /// and its attempts so far, which a batch's limit counts, would be forgotten. The scope may leave the
    /// provider out that the profile says.
    fn is_paid(&self) -> bool {
        let of = &self.payload;
        let said = [
            &of["scope"]["provider"],
            &of["profileSnapshot"]["providerKey"],
        ];
        said.iter()
            .any(|one| js::trim(one.as_str().unwrap_or_default()).to_lowercase() == "scrydex")
    }

    /// Its progress in another phase.
    fn progress_in(&self, phase: &str) -> Value {
        let mut progress = self.progress.clone();
        progress["phase"] = phase.into();
        progress
    }
}

struct Change<'a> {
    db: Session,
    id: &'a str,
    caller: &'a Caller,
}

/// Each of the three. An import that already is what its operator asks for is told as it is.
pub async fn command(db: &Pool, path: &str, id: &str, caller: &Caller) -> Result<Answer, Stop> {
    let Open(db) = Open::begin(db).await?;
    let mut change = Change { db, id, caller };
    let done = change.make(path).await?;
    change.db.commit().await?;
    Ok(done.map_or_else(Refusal::answer, |told| {
        Answer::new(StatusCode::ACCEPTED, told)
    }))
}

impl Change<'_> {
    async fn row(&mut self, sql: &str, more: &[Param<'_>]) -> Result<Option<Row>, Stop> {
        let mut binds: Vec<Param<'_>> = vec![(&self.id, Type::TEXT)];
        binds.extend_from_slice(more);
        let rows = self.db.query(sql, &binds).await?;
        let row = rows.first().map(node_row).transpose();
        Ok(row.map_err(|_| unread())?)
    }

    async fn job(&mut self, sql: &str) -> Result<Result<Job, Refusal>, Stop> {
        let row = self.row(sql, &[]).await?;
        Ok(Job::read(row, self.caller)?)
    }

    async fn make(&mut self, path: &str) -> Done {
        let seen = match self.job(READ).await? {
            Ok(job) => job,
            Err(refusal) => return Ok(Err(refusal)),
        };
        // The extension's answer takes the request before the job, and so does this.
        let is_asked_again = seen.is_browser_s() && path != RESUME;
        let request = if is_asked_again {
            self.row(REQUEST, &[]).await?
        } else {
            None
        };
        let job = match self.job(HELD).await? {
            Ok(job) => job,
            Err(refusal) => return Ok(Err(refusal)),
        };
        match (path, is_asked_again) {
            (CANCEL, true) => self.withdraw(job, request).await,
            (CANCEL, false) => self.stop(job).await,
            (RETRY, true) => self.ask_again(job, request).await,
            (RETRY, false) => self.retry(job).await,
            _ => self.resume(job).await,
        }
    }

    /// Tells whoever follows the job what a statement has just made of it.
    async fn announced(&mut self, row: Option<Row>) -> Result<Value, Stop> {
        let told = imports::told(&row.ok_or_else(unread)?, self.caller)?;
        let told = told.ok_or_else(unread)?;
        let mut event = told.clone();
        // Of a job that goes on, only the job itself says what it has done so far.
        if event["status"] != "completed" && event["status"] != "failed" {
            event["result"] = Value::Null;
        }
        EVENTS.add(&mut self.db, self.id, &event).await?;
        Ok(told)
    }

    async fn stop(&mut self, job: Job) -> Done {
        if job.status() == "failed" && job.is_cancelled() {
            return Ok(Ok(job.told));
        }
        if !job.is_open() {
            return Ok(Err(Refusal::State));
        }
        let progress = js::stringify(&job.progress_in("failed"));
        let more: [Param<'_>; 2] = [(&progress, Type::TEXT), (&CANCELLED, Type::TEXT)];
        let row = self.row(STOPPED, &more).await?;
        self.announced(row).await.map(Ok)
    }

    async fn retry(&mut self, job: Job) -> Done {
        if job.is_retired() {
            return Ok(Err(Refusal::Action));
        }
        if job.status() == "running" && job.is_unclaimed {
            return self.resume(job).await;
        }
        if job.is_open() {
            return Ok(Ok(job.told));
        }
        if job.told["operatorStatus"] == "completed" {
            return Ok(Err(Refusal::State));
        }
        if job.is_paid() {
            return Ok(Err(Refusal::Paid));
        }
        // What was done stays done.
        let result = &job.told["result"];
        let (asked, kept) = if result.is_null() {
            (job.progress["total"].clone(), Vec::new())
        } else {
            let outcomes = result["outcomes"].as_array().ok_or_else(unread)?;
            let kept = outcomes.iter().filter(|one| one["status"] != "failed");
            (result["requested"].clone(), kept.cloned().collect())
        };
        let progress = progress(kept.len(), &asked, None, "queued");
        self.wait(progress, Some(summary(&asked, kept))).await
    }

    async fn resume(&mut self, job: Job) -> Done {
        if job.is_browser_s() && job.is_open() {
            return Ok(Ok(job.told));
        }
        if job.is_retired() {
            return Ok(Err(Refusal::Action));
        }
        match job.status() {
            "queued" => Ok(Ok(job.told)),
            "running" if !job.is_unclaimed => Ok(Ok(job.told)),
            "running" if job.is_paid() => Ok(Err(Refusal::Paid)),
            "running" => {
                let result = Some(job.told["result"].clone()).filter(|result| !result.is_null());
                self.wait(job.progress_in("queued"), result).await
            }
            _ => Ok(Err(Refusal::State)),
        }
    }

    /// Leaves the job to the workers once more, and says so of the scope whose sync asked for it.
    async fn wait(&mut self, progress: Value, result: Option<Value>) -> Done {
        let told = self.requeued(&progress, result).await?;
        if let Some(run) = told["syncRunId"].as_str() {
            let rows = self.db.query(PARENT, &[(&run, Type::TEXT)]).await?;
            let row = rows.first().map(node_row).transpose();
            if let Some(row) = row.map_err(|_| unread())? {
                let run = jobs::read(&row["payload"])?;
                if let Some(unit) = import_unit::waiting(&run, &told, &now()) {
                    let unit = js::stringify(&unit);
                    self.db.execute(KEEP_UNIT, &[(&unit, Type::TEXT)]).await?;
                }
            }
        }
        Ok(Ok(told))
    }

    async fn requeued(&mut self, progress: &Value, result: Option<Value>) -> Result<Value, Stop> {
        let progress = js::stringify(progress);
        let result = result.as_ref().map(js::stringify);
        let more: [Param<'_>; 2] = [(&progress, Type::TEXT), (&result, Type::TEXT)];
        let row = self.row(WAITING, &more).await?;
        self.announced(row).await
    }

    /// The extension is no longer asked. What it answers later finds a closed request.
    async fn withdraw(&mut self, job: Job, request: Option<Row>) -> Done {
        if request.is_none_or(|request| request["is_open"] != true) {
            let is_done = job.is_cancelled();
            return Ok(is_done.then_some(job.told).ok_or(Refusal::State));
        }
        self.db
            .execute(CLOSE_REQUEST, &[(&self.id, Type::TEXT)])
            .await?;
        let one = json!(1);
        let progress = js::stringify(&progress(1, &one, Some("failed"), "failed"));
        let result = js::stringify(&summary(
            &one,
            vec![json!({
                "providerKey": "tcgplayer",
                "languageCode": "en",
                "expansionId": null,
                "status": "failed",
                "observed": 0,
                "reapplied": 0,
                "reason": CANCELLED,
            })],
        ));
        let more: [Param<'_>; 3] = [
            (&progress, Type::TEXT),
            (&result, Type::TEXT),
            (&CANCELLED, Type::TEXT),
        ];
        let row = self.row(STOPPED_REQUEST, &more).await?;
        let told = self.announced(row).await?;
        self.keep_linked(&told, "failed").await?;
        Ok(Ok(told))
    }

    async fn ask_again(&mut self, job: Job, request: Option<Row>) -> Done {
        let Some(request) = request.filter(|_| job.status() != "completed") else {
            return Ok(Err(Refusal::State));
        };
        if job.status() != "failed" {
            return Ok(Ok(job.told));
        }
        let key = request["execution_key"].as_str().ok_or_else(unread)?;
        let name = format!("catalog-set-names:{key}");
        self.db.query(SAME_REQUESTS, &[(&name, Type::TEXT)]).await?;
        let asked = self.db.query(IS_ASKED, &[(&key, Type::TEXT)]).await?;
        if !asked.is_empty() {
            return Ok(Err(Refusal::State));
        }
        let one = json!(1);
        let progress = progress(0, &one, None, "queued");
        let told = self
            .requeued(&progress, Some(summary(&one, Vec::new())))
            .await?;
        self.db
            .execute(ASK_AGAIN, &[(&self.id, Type::TEXT)])
            .await?;
        self.keep_linked(&told, "pending").await?;
        Ok(Ok(told))
    }

    /// `updateLinkedScopes`
    async fn keep_linked(&mut self, told: &Value, state: &str) -> Result<(), Stop> {
        let result = &told["result"];
        let unit = js::stringify(&json!({
            "state": state,
            "last_operator_status": told["operatorStatus"],
            "error_message": told["errorMessage"],
            "observed_count": result["observed"],
            "changed_count": result["imported"],
            "requested_count": 1,
            "failed_count": result["failed"],
            "last_started_at": told["startedAt"],
            "last_completed_at": told["completedAt"],
            "updated_at": told["updatedAt"],
        }));
        let binds: [Param<'_>; 2] = [(&self.id, Type::TEXT), (&unit, Type::TEXT)];
        self.db.execute(KEEP_LINKED, &binds).await?;
        Ok(())
    }
}

/// `bulkProgress`
fn progress(completed: usize, total: &Value, status: Option<&str>, phase: &str) -> Value {
    json!({
        "phase": phase,
        "completed": completed,
        "total": total,
        "currentName": null,
        "status": status,
    })
}

/// `summarizeIntegrationJobOutcomes`
fn summary(requested: &Value, outcomes: Vec<Value>) -> Value {
    let of = |status: &str| {
        outcomes
            .iter()
            .filter(|one| one["status"] == status)
            .count()
    };
    let sum =
        |member: &str| -> u64 { outcomes.iter().filter_map(|one| one[member].as_u64()).sum() };
    json!({
        "requested": requested,
        "imported": of("imported"),
        "observed": sum("observed"),
        "reapplied": sum("reapplied"),
        "skipped": of("skipped"),
        "failed": of("failed"),
        "outcomes": outcomes,
    })
}
