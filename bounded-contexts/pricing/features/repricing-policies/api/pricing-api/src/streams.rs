//! Where a seller's jobs stand, told as they go on: the `/events` routes of
//! `bulk-reprice-ingestion/api/route.ts`, `recommendations/api/route.ts` and
//! `repricing-engine/api/dry-run-route.ts`.

use crate::{bulk, dry_runs, recommendations};
use chase_sets_api_mounts::{
    Access, Answer, Call, Failed,
    job_events::{self, Found, Job},
    rows::Bind,
};
use chase_sets_event_store::Pool;
use http::StatusCode;
use serde_json::Value;

const BULK: &str = chase_sets_api_mounts::job_events!(
    "pricing_bulk_reprice_jobs",
    "pricing_bulk_reprice_job_events"
);
const RECOMMENDATIONS: &str = chase_sets_api_mounts::job_events!(
    "pricing_recommendation_jobs",
    "pricing_recommendation_job_events"
);
/// `listDryRunEvents`, with the status `getDryRun` tells. Of an event only its status is told.
const DRY_RUNS: &str = "SELECT run.status AS job_status, event.sequence, 'status' AS event_name, \
        jsonb_build_object('status', event.snapshot->>'status') AS snapshot \
    FROM (SELECT run.dry_run_id, CASE WHEN job.status = 'failed' THEN job.status ELSE run.status END AS status \
        FROM pricing_repricing_dry_runs AS run JOIN pricing_repricing_dry_run_jobs AS job \
            ON job.job_id = run.dry_run_id AND job.payload->>'sellerAccountId' = run.seller_account_id \
        WHERE run.seller_account_id = $3 AND run.dry_run_id = $1) AS run \
    LEFT JOIN LATERAL (SELECT sequence, snapshot FROM pricing_repricing_dry_run_job_events \
        WHERE job_id = run.dry_run_id AND sequence > $2 ORDER BY sequence LIMIT 100) AS event ON true \
    ORDER BY event.sequence";

/// A job of an account that has been looked for.
struct Of {
    db: Pool,
    account: String,
    id: String,
}

impl Of {
    fn new(db: &Pool, account: &str, id: &str) -> Self {
        Self {
            db: db.clone(),
            account: account.to_owned(),
            id: id.to_owned(),
        }
    }

    async fn after(&self, sql: &str, sequence: i64) -> Result<Found, Failed> {
        let of = [Bind::Text(&self.id), Bind::Whole(sequence)];
        job_events::events(&self.db, sql, &of).await
    }

    /// `streamLimitKey`: all of an account's streams are counted together.
    fn key(&self) -> String {
        format!("account:{}", self.account)
    }
}

/// `GET /account/bulk-reprice/jobs/{jobId}/events`
pub async fn bulk_job(db: &Pool, call: Call) -> Result<Answer, Failed> {
    if let Err(missing) = bulk::policy(db).await? {
        return Ok(missing);
    }
    let account = match bulk::seller(call.caller.as_ref()) {
        Ok(caller) => &caller.account_id,
        Err(refused) => return Ok(refused),
    };
    let id = call.params.get("jobId");
    if bulk::find(db, account, id).await?.is_none() {
        let status = StatusCode::NOT_FOUND;
        return Ok(Answer::error(status, "not_found", bulk::NOT_FOUND));
    }
    let of = Of::new(db, account, id);
    let feed = job_events::feed(&call, of.key(), BulkJob(of));
    // The rule of the route asks for nobody, because whether bulk prices are on comes first.
    Ok(Answer::feed(
        feed.while_may(Access::Permission(bulk::MANAGE)),
    ))
}

/// `GET /account/recommendation-jobs/{jobId}/events`
pub async fn recommendation_job(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let (account, id) = (&call.signed_in()?.account_id, call.params.get("jobId"));
    if recommendations::found(db, account, id).await?.is_none() {
        return Ok(recommendations::missing(recommendations::JOB_NOT_FOUND));
    }
    let of = Of::new(db, account, id);
    let feed = job_events::feed(&call, of.key(), RecommendationJob(of));
    Ok(Answer::feed(feed))
}

/// `GET /account/repricing-policies/dry-runs/{dryRunId}/events`
pub async fn dry_run(db: &Pool, call: Call) -> Result<Answer, Failed> {
    let (account, id) = (&call.signed_in()?.account_id, call.params.get("dryRunId"));
    if dry_runs::found(db, account, id).await?.is_none() {
        return Ok(dry_runs::missing());
    }
    let of = Of::new(db, account, id);
    let feed = job_events::feed(&call, of.key(), DryRun(of));
    Ok(Answer::feed(feed))
}

struct BulkJob(Of);

impl Job for BulkJob {
    /// An event keeps the state of the moment its job ended. Later results change the counts, so the
    /// event of a job that has ended tells what a read of the job does.
    async fn after(&self, sequence: i64) -> Result<Found, Failed> {
        let mut found = self.0.after(BULK, sequence).await?;
        let is_over = |data: &Value| data["status"].as_str().is_some_and(bulk::is_ended);
        if found.events.iter().any(|event| is_over(&event.data))
            && let Some(now) = self.now().await?
        {
            let ended = found.events.iter_mut().filter(|event| is_over(&event.data));
            ended.for_each(|event| event.data = now.clone());
        }
        Ok(found)
    }

    async fn now(&self) -> Result<Option<Value>, Failed> {
        let Of { db, account, id } = &self.0;
        match bulk::find(db, account, id).await? {
            Some(job) => bulk::counts(db, job).await.map(Some),
            None => Ok(None),
        }
    }
}

struct RecommendationJob(Of);

impl Job for RecommendationJob {
    async fn after(&self, sequence: i64) -> Result<Found, Failed> {
        self.0.after(RECOMMENDATIONS, sequence).await
    }

    async fn now(&self) -> Result<Option<Value>, Failed> {
        let Of { db, account, id } = &self.0;
        recommendations::found(db, account, id).await
    }
}

struct DryRun(Of);

impl Job for DryRun {
    async fn after(&self, sequence: i64) -> Result<Found, Failed> {
        let Of { db, account, id } = &self.0;
        let of = [Bind::Text(id), Bind::Whole(sequence), Bind::Text(account)];
        job_events::events(db, DRY_RUNS, &of).await
    }

    async fn now(&self) -> Result<Option<Value>, Failed> {
        let Of { db, account, id } = &self.0;
        dry_runs::found(db, account, id).await
    }
}
