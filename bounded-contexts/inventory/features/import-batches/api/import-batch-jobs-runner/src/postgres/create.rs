//! A job that makes a batch: one unit for each row of its source, which stores the
//! row with what it comes to.
use super::{
    CREATE, batch, cutover, now_ms, progress,
    records::Stored,
    source::{PAGE, Source, batch_of},
    stock,
};
use crate::{matching::validate, validation::Import};
use chase_sets_projection_runner::postgres::{
    Error, Handler,
    lane::{Claim, DurableJobStatus, Ended, Halt, Held, Lane, Parent, Record, UnitEnd, UnitState},
};
use serde_json::{Value, json};

/// What the asker reads when a row could not be stored.
pub(crate) const FAILED: &str = "import_validation_failed_reconciliation_required";
pub(super) const OPEN: &str = "SELECT 1 FROM inventory_import_batch_jobs WHERE job_id = $1 AND status IN ('queued', 'running') FOR UPDATE";
/// `enqueueCreateWorkUnits`, which names the same kind whichever its job is.
const FILL: &str = "INSERT INTO inventory_import_batch_work_units
       (job_id, unit_id, unit_kind, state, payload, created_at, updated_at)
     SELECT $1, source.row_number::text, 'create-snapshot-v1', 'queued',
       jsonb_build_object('rowNumber', source.row_number), now(), now()
     FROM inventory_import_snapshot_rows AS source
     WHERE source.input_id = $2
     ON CONFLICT (job_id, unit_id) DO NOTHING";
/// The job's units, how many of them ended, how many of those failed, and how many
/// say of their row what the batch does.
pub(crate) const UNITS: &str = "SELECT COUNT(*)::integer AS total,
        COUNT(*) FILTER (WHERE unit.state IN ('completed', 'failed', 'skipped'))::integer AS terminal,
        COUNT(*) FILTER (WHERE unit.state = 'failed')::integer AS failed,
        COUNT(row.row_id)::integer AS outcomes
       FROM inventory_import_batch_work_units AS unit
       LEFT JOIN inventory_import_batch_rows AS row ON row.batch_id = $2
         AND row.row_number = (unit.payload->>'rowNumber')::integer
         AND unit.result->>'rowId' = row.row_id AND unit.result->>'status' = row.status
       WHERE unit.job_id = $1 AND unit.unit_kind = ANY($3::text[])";

/// `openCreateParentUpdate`: how far the job says it is, unless none of its units is open.
pub(crate) const LEFT: &str = "SELECT (job.progress->>'completed')::integer AS completed, (job.progress->>'total')::integer AS total
       FROM inventory_import_batch_jobs AS job
       WHERE job.job_id = $1
         AND EXISTS (
           SELECT 1 FROM inventory_import_batch_work_units AS unit
           WHERE unit.job_id = job.job_id AND unit.state IN ('queued', 'running'))";

/// Cuts the job into its units, once all of its source has been read.
pub(super) async fn cut(claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
    let job = claim.job().clone();
    job.context().ok_or(Error::State)?;
    let source = Source::of(&job)?;
    let work = async |held: &mut Held<'_, '_>| {
        let header = source.header(held).await?;
        let mut after = 0;
        loop {
            let rows = source.page(held, &header, after).await?;
            match rows.last() {
                Some(last) if rows.len() == PAGE => after = last.number,
                _ => break,
            }
        }
        fill(held, &job).await?;
        // Its units may all have ended while it waited to be claimed again.
        if held.all_ended().await? {
            let parent = told(held, &job).await?;
            return held.conclude(&parent).await;
        }
        held.requeue().await
    };
    claim.on(work).await
}

/// Gives each row of the job that has none a unit. Returns how many it gave.
async fn fill(handler: &Handler<'_>, job: &Record) -> Result<u64, Error> {
    let source = Source::of(job)?;
    super::execute(handler, FILL, &[&job.id, &source.input]).await
}

/// Stores the unit's row, unless the batch already has it.
pub(super) async fn store(lane: &impl Lane, claim: &mut Claim<'_, '_>) -> Result<Ended, Halt> {
    let job = claim.job().clone();
    let source = Source::of(&job)?;
    let number = claim
        .unit()
        .and_then(|unit| unit.payload["rowNumber"].as_i64());
    let number = number.and_then(|number| i32::try_from(number).ok());
    let number = number.ok_or(Error::State)?;
    let (batch, account) = (source.batch, source.account);
    let work = async |held: &mut Held<'_, '_>| {
        let header = source.header(held).await?;
        if !source.asked(&header) {
            return Err(Error::State.into());
        }
        let row = source.row(held, &header, number).await?;
        let (came, id, status) = match batch::kept(held, batch, account, number).await? {
            Some((id, status)) => (None, id, status),
            None => {
                let handler = &**held;
                let records = Stored { handler, account };
                let import = Import {
                    mode: header.mode,
                    native: header.native(),
                    now: now_ms()?,
                };
                let came = validate(&row, import, &records).await?;
                let status = came.status().to_owned();
                (Some(came), batch::row_id(batch, number), status)
            }
        };
        // A job that ended meanwhile gets nothing more in its batch. Its row is
        // locked before the batch, as the incumbent does.
        if !super::query(held, OPEN, &[&job.id]).await?.is_empty() {
            batch::begin(held, batch, &header).await?;
            if let Some(came) = &came {
                batch::store(held, batch, header.mode, &row, came).await?;
            }
        }
        let result = json!({ "rowId": id, "status": status });
        let state = match status.as_str() {
            "rejected" => UnitState::Skipped,
            _ => UnitState::Completed,
        };
        let end = UnitEnd {
            state,
            result: Some(&result),
            message: None,
        };
        held.finish(lane, end).await
    };
    claim.on(work).await
}

/// What the job says once one of its units ended. The last of a Live export's rows
/// also has the export compared with the seller's stock.
pub(super) async fn parent(held: &Held<'_, '_>, ended: UnitState) -> Result<Parent, Halt> {
    let job = held.job();
    if ended == UnitState::Failed {
        let told = match batch_of(job) {
            Some(_) => told(held, job).await?,
            None => Parent {
                progress: job.progress.clone(),
                result: None,
                status: DurableJobStatus::Failed,
            },
        };
        return Ok(Parent {
            status: DurableJobStatus::Failed,
            ..told
        });
    }
    if let Some(left) = super::query(held, LEFT, &[&job.id]).await?.first() {
        let count = |name: &str| super::column::<i32>(left, name);
        let (ended, total) = (count("completed")? + 1, json!(count("total")?));
        return Ok(Parent {
            progress: progress("processing", ended, &total, None, "Validated row."),
            result: None,
            status: DurableJobStatus::Running,
        });
    }
    let told = told(held, job).await?;
    if told.status == DurableJobStatus::Completed {
        let source = Source::of(job)?;
        cutover::verify(held, source.account, source.batch).await?;
    }
    Ok(told)
}

/// `importBatchCreateParentUpdateFromWorkUnits`: complete once each row its source
/// has is a unit that ended, and says of its row what the batch does. A job that was
/// cut in part goes on with the rest of its rows. Rows that are complete are then
/// compared with each other, unless they are a Live export's, which is never applied.
pub(super) async fn told(handler: &Handler<'_>, job: &Record) -> Result<Parent, Error> {
    let id = batch_of(job).ok_or(Error::State)?;
    let account = job.payload["accountId"].as_str().unwrap_or_default();
    batch::count(handler, id).await?;
    let kinds = CREATE.as_slice();
    let rows = super::query(handler, UNITS, &[&job.id, &id, &kinds]).await?;
    let row = rows.first().ok_or(Error::State)?;
    let count = |name: &str| super::column::<i32>(row, name);
    let (units, ended) = (count("total")?, count("terminal")?);
    let (failed, outcomes) = (count("failed")?, count("outcomes")?);
    let total = &job.progress["total"];
    let all = ended == units && failed == 0;
    let counted = [units, outcomes].iter().all(|count| *total == json!(count));
    if all && !counted && fill(handler, job).await? == 0 {
        return Err(Error::State);
    }
    let complete = all && counted && units > 0;
    if complete
        && super::query(handler, cutover::SHADOW, &[&id])
            .await?
            .is_empty()
    {
        stock::refuse_unclear(handler, id, account).await?;
    }
    let mut batch = batch::read(handler, id, account).await?;
    if complete && let Some(batch) = &mut batch {
        batch.insert("status".into(), json!("ready-to-commit"));
    }
    let (phase, message, status) = if complete {
        let message = "Import validation completed.";
        ("completed", message, DurableJobStatus::Completed)
    } else {
        ("processing", "Validated row.", DurableJobStatus::Running)
    };
    Ok(Parent {
        progress: progress(phase, ended, total, None, message),
        // The incumbent stores a null for a batch that is gone.
        result: Some(batch.map_or(Value::Null, |batch| json!({ "batch": batch }))),
        status,
    })
}
