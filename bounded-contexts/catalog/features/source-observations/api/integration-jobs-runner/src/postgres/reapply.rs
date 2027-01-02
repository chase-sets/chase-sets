//! Promoted observations that an operator has brought up to date, each a unit of its job.
use super::{Imports, at, fail, versions};
use crate::{
    job::{self, Scope, UNCLAIMED},
    profile::{importing, snapshotted},
};
use chase_sets_catalog_bulk_review_jobs_runner::{
    job::Served,
    observation::{NOW, REAPPLY},
    postgres::{Promotes, Settings},
    promotion::{apply::Told, list, text},
};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    append::Context,
    lane::{
        Claim, DurableJobStatus, Ended, Halt, Held, Parent, Reconciled, Record, UnitEnd, UnitState,
    },
};
use serde_json::{Value, json};

pub(super) const WORK_UNITS: &str = "catalog_source_observation_integration_work_units";
pub(super) const KINDS: &[&str] = &[REAPPLY];
pub(super) const FAILED: &str = "Source Observation integration reapply failed.";

const UNITS: &str = "SELECT unit_id, state IN ('completed', 'failed', 'skipped'), result
     FROM catalog_source_observation_integration_work_units
     WHERE job_id = $1
     ORDER BY created_at, unit_id";
/// Whether nobody works on a job that has no unit left, and none is still on its way. Whoever asks for
/// a job writes its units after it, and how many it says at once.
const FREE: &str = "SELECT (claimed_until IS NULL OR claimed_until <= now())
         AND (status <> 'queued' OR coalesce(progress->>'total', '') = '0'
             OR created_at <= now() - interval '5 minutes')
     FROM catalog_source_observation_integration_durable_jobs
     WHERE job_id = $1";
/// `listSourceObservationIdsForReapply` without those that have an outcome. Units that are made
/// together are worked in the order of their ids.
const SELECTED: &str = "SELECT observation_id
     FROM catalog_source_observations
     WHERE status = 'promoted'
       AND ($1 = '' OR provider_key = $1)
       AND ($2 = '' OR language_code = $2)
       AND ($3 = '' OR coalesce(source_payload->>'productLineId',
           source_payload->'detail'->>'productLineId', normalized->>'productLineId',
           normalized->'mergeIdentity'->>'productLineId') = $3)
       AND ($4 = '' OR normalized->>'seriesId' = $4)
       AND ($5 = '' OR CASE WHEN $1 = 'tcgdex'
           THEN lower($5) IN (lower(normalized->>'setId'), lower(normalized->>'expansionId'),
               lower(normalized->>'setName'), lower(normalized->>'expansionName'))
           ELSE $5 IN (normalized->>'setId', normalized->>'expansionId', normalized->>'setName')
           END)
       AND ($6 = '' OR normalized->>'kind' = $6)
       AND observation_id <> ALL($7::text[])";
/// As the one who asked for the job has its units written. One that ended and left the job no outcome
/// is worked again.
const CUT: &str = "INSERT INTO catalog_source_observation_integration_work_units
         (job_id, unit_id, unit_kind, state, payload, created_at, updated_at)
     SELECT $1, id, 'reapply', 'queued', $3::jsonb || jsonb_build_object('observationId', id),
         now(), now()
     FROM unnest($2::text[]) AS id
     ON CONFLICT (job_id, unit_id) DO UPDATE SET state = 'queued', payload = excluded.payload,
         result = NULL, error_message = NULL, attempt_count = 0, completed_at = NULL,
         updated_at = now()";

impl Promotes for Imports {
    fn settings(&self) -> &Settings {
        &self.settings.promotions
    }

    fn context(job: &Record) -> Result<Context, String> {
        let words = "Source Observation integration job is missing event context.";
        job.context().ok_or_else(|| words.to_owned())
    }

    fn modeless(job: &str) -> String {
        job::modeless(job)
    }

    async fn result(&self, held: &mut Held<'_, '_>, told: &Told) -> Result<Value, Halt> {
        outcome(held, told.status, told.reason.as_deref()).await
    }
}

/// How the unit of this claim ended, with whose it is.
async fn outcome(held: &Held<'_, '_>, status: &str, reason: Option<&str>) -> Result<Value, Halt> {
    let scope = Scope::read(&held.job().payload["scope"]);
    let provider = match scope.of("provider") {
        Some(provider) => provider.to_owned(),
        None => {
            let stored = versions(&**held, "").await?;
            let first = importing(&stored).map(|one| one.version.provider.clone());
            first.unwrap_or_default()
        }
    };
    let unit = held.unit().ok_or(Error::State)?;
    let id = text(&unit.payload, "observationId").unwrap_or_default();
    let of = [&provider, scope.of("language").unwrap_or_default(), id];
    Ok(job::reapplied(of, status, reason))
}

/// How a unit ends whose claims were lost each time, where only the unit says what it is about.
pub(super) fn lost(payload: &Value, message: &str) -> Value {
    let provider = text(&payload["profileSnapshot"], "providerKey").unwrap_or_default();
    let id = text(payload, "observationId").unwrap_or_default();
    job::reapplied([provider, "", id], "failed", Some(message))
}

/// Ends the unit of this claim, which failed for a reason that has no words of its own.
pub(super) async fn failed(lane: &Imports, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
    let end = async |held: &mut Held<'_, '_>| {
        let result = outcome(held, "failed", Some(FAILED)).await?;
        let end = UnitEnd {
            state: UnitState::Failed,
            result: Some(&result),
            message: Some(FAILED),
        };
        held.finish(lane, end).await
    };
    claim.on(end).await
}

/// `integrationParentUpdateFromWorkUnits`
pub(super) async fn parent(held: &mut Held<'_, '_>) -> Result<Parent, Halt> {
    let mut units = Vec::new();
    for row in held.rows(UNITS, &[&held.job().id]).await? {
        units.push(Served {
            id: at(&row, 0)?,
            ended: at(&row, 1)?,
            outcome: at(&row, 2)?,
        });
    }
    let job = held.job();
    let (progress, result, is_over) = job::counted(&job.progress, job.result.as_ref(), units);
    Ok(Parent {
        progress,
        result: Some(result),
        status: match is_over {
            true => DurableJobStatus::Completed,
            false => DurableJobStatus::Running,
        },
    })
}

/// What is left of a job.
struct Left {
    /// How many observations it is about.
    requested: usize,
    ids: Vec<String>,
}

/// `processIntegrationReapplyJobTurn` of a job that is open with no unit left. What it still
/// selects becomes units of it, and it completes once that is nothing.
pub(super) async fn reconcile(
    lane: &Imports,
    handler: &mut Handler<'_>,
    job: &Record,
) -> Result<Reconciled, Error> {
    let free = handler.rows(FREE, &[&job.id]).await?;
    if !at::<bool>(free.first().ok_or(Error::Database)?, 0)? {
        return Ok(Reconciled::Left);
    }
    let left = match left(lane, handler, job).await {
        Ok(left) => left,
        Err(Halt::Fail(message)) => {
            let progress = job::stopped(&job.progress);
            return Ok(Reconciled::Failed { progress, message });
        }
        Err(Halt::Error(error)) => return Err(error),
        Err(Halt::Lost | Halt::Pause) => return Err(Error::State),
    };
    let requested = left.requested;
    if left.ids.is_empty() {
        return Ok(Reconciled::Completed {
            progress: job::progress((requested, requested), None, None, "completed"),
            result: Some(job::result(requested, outcomes(job))),
        });
    }
    let of = |member: &str| job.payload.get(member).cloned().unwrap_or_default();
    let payload = json!({
        "profileSnapshot": of("profileSnapshot"),
        "reapplyProfileMode": of("reapplyProfileMode"),
    });
    let cut = handler.run(CUT, &[&job.id, &left.ids, &payload]).await?;
    if cut == 0 {
        return Err(Error::State);
    }
    Ok(Reconciled::Left)
}

fn outcomes(job: &Record) -> &[Value] {
    let result = job.result.as_ref();
    result.map_or(&[][..], |result| list(result, "outcomes"))
}

async fn left(lane: &Imports, handler: &Handler<'_>, job: &Record) -> Result<Left, Halt> {
    if job.context().is_none() {
        return Err(Halt::Fail(UNCLAIMED.into()));
    }
    let scope = Scope::read(&job.payload["scope"]);
    let reapplies = &lane.settings.promotions.reapplies;
    reapplies
        .allows_provider(scope.of("provider"))
        .map_err(fail)?;
    let mode = job::mode(&job.payload);
    // A job for one unit of a provider takes what the version maps that it was queued with.
    let of_unit = scope.of("ingestionUnitKey").is_some() && mode == Some(NOW);
    let snapshot = Some(&job.payload["profileSnapshot"]).filter(|of| of_unit && !of.is_null());
    let mut kind = String::new();
    if let Some(snapshot) = snapshot {
        let provider = text(snapshot, "providerKey").unwrap_or_default();
        let stored = versions(handler, provider).await?;
        let found = snapshotted(&stored, snapshot).map_err(Halt::Fail)?;
        let mapping = &found.version.profile["normalizedObservationMapping"];
        kind = text(mapping, "kind").unwrap_or_default().trim().to_owned();
    }
    let done = outcomes(job);
    let ids = done.iter().filter_map(|one| text(one, "expansionId"));
    let ids: Vec<&str> = ids.collect();
    let of = |member: &str| scope.of(member).unwrap_or_default();
    let rows = handler
        .rows(
            SELECTED,
            &[
                &of("provider"),
                &of("language"),
                &of("productLineId"),
                &of("seriesId"),
                &of("setId"),
                &kind,
                &ids,
            ],
        )
        .await?;
    let ids: Result<Vec<String>, Error> = rows.iter().map(|row| at(row, 0)).collect();
    let ids = ids?;
    if !ids.is_empty() && mode.is_none() {
        return Err(Halt::Fail(job::modeless(&job.id)));
    }
    let counts = match &job.result {
        Some(result) => &result["requested"],
        None => &job.progress["total"],
    };
    let asked = counts.as_u64().and_then(|of| usize::try_from(of).ok());
    Ok(Left {
        requested: asked.unwrap_or(0).max(done.len() + ids.len()),
        ids,
    })
}
