//! How far the promotion of a set is, whoever started it, and how many of its promoted cards need
//! another one, and whether an import of it has to end first. `source-observation-scope-promotion.ts`.

use crate::{review_jobs::STOPPED, set_imports};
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

/// The promoted cards that an import changed after the last finished promotion started, or that it
/// failed for. Without a finished one, those whose record differs from the reviewed one.
pub const NEWER: &str = "WITH settled AS MATERIALIZED ( SELECT job_id, created_at FROM catalog_source_observation_bulk_review_jobs WHERE job_kind = $2 AND status = 'completed' AND payload->>'scopeRecordId' = $1 ORDER BY created_at DESC, job_id ASC LIMIT 1 ) SELECT count(*)::integer AS newer FROM catalog_merge_candidates AS candidate LEFT JOIN settled ON true WHERE candidate.scope_record_id = $1 AND candidate.status = 'promoted' AND candidate.applied_catalog_item_id IS NOT NULL AND ( EXISTS ( SELECT 1 FROM catalog_source_observation_bulk_review_work_units AS unit WHERE unit.job_id = settled.job_id AND unit.unit_id = candidate.candidate_id AND (unit.state = 'failed' OR unit.result->>'status' = 'failed') ) OR EXISTS ( SELECT 1 FROM catalog_merge_candidate_observations AS member WHERE member.candidate_id = candidate.candidate_id AND CASE WHEN settled.job_id IS NULL THEN EXISTS ( SELECT 1 FROM catalog_source_observations AS observation WHERE observation.observation_id = member.observation_id AND observation.source_record_hash <> member.source_record_hash ) ELSE EXISTS ( SELECT 1 FROM event_store_events AS event WHERE event.stream_id = 'catalog.source-observation-' || member.observation_id AND event.event_type IN ('catalog.source-observation.recorded', 'catalog.source-observation.changed') AND event.recorded_at > settled.created_at ) END ) )";

/// It names nobody, and it is null before the first one.
pub async fn read(db: &Pool, scope: &str, caller: &Caller) -> Result<Answer, Failed> {
    let binds = [
        Bind::Text(scope),
        Bind::Texts(&PROMOTING),
        Bind::Texts(&LATER),
        Bind::Text(STOPPED),
        Bind::Text(&caller.tenant_id),
        Bind::Text(&caller.account_id),
        Bind::Text(&caller.user_id),
    ];
    let told = rows::all(db, LATEST, &binds).await?.pop();
    let binds = [Bind::Text(scope), Bind::Text(PROMOTING[1])];
    let newer = rows::all(db, NEWER, &binds).await?.pop();
    let newer = newer.and_then(|mut row| row.remove("newer"));
    let importing = set_imports::is_open(db, scope).await?;
    Ok(Answer::ok(json!({
        "promotion": told.map(Value::Object),
        "newerCards": newer.unwrap_or(json!(0)),
        "importing": importing,
    })))
}
