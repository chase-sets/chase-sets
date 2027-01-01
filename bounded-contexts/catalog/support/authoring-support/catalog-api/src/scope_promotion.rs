//! How far the promotion of a set is, whoever started it. `source-observation-scope-promotion.ts`.

use crate::review_jobs::STOPPED;
use chase_sets_api_mounts::{
    Answer, Caller, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::Pool;
use serde_json::{Value, json};

pub const ONE: &str = "/api/catalog/source-observations/scopes/{scopeRecordId}/promotion";

/// The jobs that promote what a set has.
pub const PROMOTING: [&str; 2] = [
    "merge-candidate-promote",
    "merge-candidate-promote-application-v1",
];
/// The jobs the workers take after every other review, and those oldest first.
pub const LATER: [&str; 3] = [
    "merge-candidate-promote",
    "merge-candidate-defer",
    "merge-candidate-promote-application-v1",
];

/// The open job that runs first, else the one that was started last. Only the caller's own has its id.
pub const LATEST: &str = "WITH latest AS MATERIALIZED ( SELECT job_id, created_at, status IN ('queued', 'running') AS is_open FROM catalog_source_observation_bulk_review_jobs WHERE job_kind = ANY($2::text[]) AND payload->>'scopeRecordId' = $1 ORDER BY is_open DESC, CASE WHEN status IN ('queued', 'running') THEN created_at END ASC, created_at DESC, job_id ASC LIMIT 1 ) SELECT CASE WHEN job.status = 'failed' AND job.error_message = $4 THEN 'cancelled' ELSE job.status END AS status, (job.progress->>'completed')::integer AS completed, (job.progress->>'total')::integer AS total, coalesce(job.progress->'counts'->>'failed', job.result->>'failed', '0')::integer AS failed, CASE WHEN job.status = 'queued' THEN ( SELECT count(*)::integer FROM catalog_source_observation_bulk_review_jobs AS other WHERE other.status IN ('queued', 'running') AND (other.job_kind <> ALL($3::text[]) OR (other.created_at, other.job_id) < (latest.created_at, latest.job_id)) ) ELSE 0 END AS ahead, CASE WHEN job.event_context->>'tenantId' = $5 AND job.event_context->'audit'->>'forAccountId' = $6 AND job.event_context->'audit'->>'performedByUserId' = $7 THEN job.job_id END AS \"ownJobId\" FROM latest JOIN catalog_source_observation_bulk_review_jobs AS job USING (job_id)";

/// It names nobody, and it is null before the first one.
pub async fn read(db: &Pool, scope: &str, caller: &Caller) -> Result<Answer, Failed> {
    let (promoting, later) = (PROMOTING.map(str::to_owned), LATER.map(str::to_owned));
    let binds = [
        Bind::Text(scope),
        Bind::Texts(&promoting),
        Bind::Texts(&later),
        Bind::Text(STOPPED),
        Bind::Text(&caller.tenant_id),
        Bind::Text(&caller.account_id),
        Bind::Text(&caller.user_id),
    ];
    let told = rows::all(db, LATEST, &binds).await?.pop();
    Ok(Answer::ok(json!({ "promotion": told.map(Value::Object) })))
}
