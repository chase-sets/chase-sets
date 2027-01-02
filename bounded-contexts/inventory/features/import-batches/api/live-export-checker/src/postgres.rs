use crate::{
    ADAPTER, Export, INVALID, Identity, JOB_KIND, MODE, REUSED, SOURCE, Staged, UNIT_KIND, context,
    notification, queued, snapshot,
};
use chase_sets_inventory_import_retention_runner::postgres::{REPLACED, SHADOWS};
use chase_sets_projection_runner::{
    js,
    postgres::{Error, Handler, append::now, row::iso_millis, steps::Steps},
};
use serde_json::{Value, json};
use std::{
    ops::Range,
    time::{Duration, Instant},
};
use tokio_postgres::{
    Row,
    types::{FromSql, ToSql},
};

const INVENTORY: &str = "inventory";
/// `INVENTORY_IMPORT_SNAPSHOT_PAGE_SIZE`.
const PAGE: usize = 100;
/// The rows of a larger export are staged so many at a time, each part in a
/// transaction of its own, before the one that queues the check.
const PART: usize = 10 * PAGE;
/// How many replaced checks an export clears away.
const REMOVED: usize = 20;
/// The channel `createPostgresDurableJobStore` notifies by default.
const JOB_CHANNEL: &str = "durable_job_events";

pub(crate) const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
pub(crate) const MARK: &str = "INSERT INTO inventory_import_connector_shadows
       (batch_id, account_id, provider_key, connection_id, snapshot_id, export_sequence, job_id, input_id, captured_at)
     VALUES ($1, $2, 'tcgplayer', $3, $4, $5::bigint, $6, $7, $8::text::timestamptz)
     ON CONFLICT (batch_id) DO NOTHING";
pub(crate) const SUPERSEDE: &str = "UPDATE inventory_import_connector_shadows AS shadow
     SET superseded_at = now()
     WHERE shadow.account_id = $1 AND shadow.connection_id = $2 AND shadow.superseded_at IS NULL
       AND shadow.export_sequence < (
         SELECT max(newest.export_sequence) FROM inventory_import_connector_shadows AS newest
         WHERE newest.account_id = $1 AND newest.connection_id = $2)";
pub(crate) const MARKED: &str =
    "SELECT superseded_at IS NOT NULL AS superseded FROM inventory_import_connector_shadows
     WHERE batch_id = $1 AND account_id = $2 FOR UPDATE";
pub(crate) const REFUSE: &str = "UPDATE inventory_import_connector_shadows SET refusal = $3 WHERE batch_id = $1 AND account_id = $2";
/// `listStorageLocations` for the first active one.
const LOCATION: &str = "SELECT storage_location_id
     FROM inventory_storage_locations
     WHERE account_id = $1 AND is_archived = false
     ORDER BY is_archived ASC, name ASC LIMIT 1";
/// Whether an export still waits for its check: it has no job, and no newer one is marked.
const WAITS: &str = "SELECT NOT EXISTS (
         SELECT 1 FROM inventory_import_connector_shadows AS newer
         WHERE newer.account_id = $1 AND newer.connection_id = $2 AND newer.export_sequence > $3::bigint)
       AND NOT EXISTS (SELECT 1 FROM inventory_import_batch_jobs WHERE job_id = $4)";
/// The hash covers the location and how a row is stored, so what was staged for another
/// location, or by a release that stores rows otherwise, is staged again.
const MOVED: &str = "DELETE FROM inventory_import_batch_job_inputs
     WHERE input_id = $1 AND account_id = $2 AND snapshot_version = 1
       AND snapshot_hash IS DISTINCT FROM $3";
/// How many rows are staged. They are in the order of the file, without a gap.
const REACHED: &str = "SELECT coalesce(max(row_index) + 1, 0)
     FROM inventory_import_snapshot_rows WHERE input_id = $1";
const COUNTED: &str = "SELECT count(*) FROM inventory_import_snapshot_rows WHERE input_id = $1";
/// What `assertMatchingCreateJob` compares of a stored job.
const JOB_OF: &str =
    "SELECT status, job_kind = $2 AND payload->>'accountId' = $3 AND payload->>'batchId' = $4
       AND payload->'create'->>'batchId' = $4 AND payload->>'idempotencyFingerprint' = $5
     FROM inventory_import_batch_jobs WHERE job_id = $1";
pub(crate) const INPUT: &str = "INSERT INTO inventory_import_batch_job_inputs
    (input_id, account_id, snapshot_version, snapshot_hash, row_count, source_key, adapter_version, quantity_mode, default_storage_location_id, created_at)
    VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, now()) ON CONFLICT (input_id) DO UPDATE
    SET snapshot_version = EXCLUDED.snapshot_version, snapshot_hash = EXCLUDED.snapshot_hash,
      row_count = EXCLUDED.row_count, source_key = EXCLUDED.source_key, adapter_version = EXCLUDED.adapter_version,
      quantity_mode = EXCLUDED.quantity_mode, default_storage_location_id = EXCLUDED.default_storage_location_id
    WHERE inventory_import_batch_job_inputs.account_id = EXCLUDED.account_id
      AND inventory_import_batch_job_inputs.snapshot_version IS NULL";
/// Whether the input is the one just given, and not another one kept under its id.
const STAGED: &str = "SELECT 1 FROM inventory_import_batch_job_inputs
     WHERE input_id = $1 AND account_id = $2 AND snapshot_version = 1 AND snapshot_hash = $3 AND row_count = $4
       AND source_key = $5 AND adapter_version = $6 AND quantity_mode = $7
       AND default_storage_location_id IS NOT DISTINCT FROM $8";
pub(crate) const ROWS: &str = "INSERT INTO inventory_import_snapshot_rows (input_id, row_number, snapshot_version, row_hash, snapshot_row, row_index, row_proof)
      SELECT $1, (row->>'rowNumber')::integer, 1, row->>'rowFingerprint', row - 'rowIndex' - 'proof', (row->>'rowIndex')::integer, row->'proof'
      FROM jsonb_array_elements($2::text::jsonb) AS row ON CONFLICT (input_id, row_number) DO NOTHING";
/// `ensureCreateBatchHeader` for a batch whose marker is there.
const BATCH: &str = "INSERT INTO inventory_import_batches (
        batch_id, account_id, status, source_key, adapter_version, quantity_mode,
        default_storage_location_id, created_at, updated_at
      ) VALUES ($1, $2, 'expired', $3, $4, $5, $6, now(), now())
      ON CONFLICT (batch_id) DO NOTHING";
/// The durable job store's `enqueue` and `appendEvent`.
const JOB: &str = "INSERT INTO inventory_import_batch_jobs (
           job_id, job_kind, status, payload, progress, event_context, created_at, updated_at
         ) VALUES ($1, $2, 'queued', $3::text::jsonb, $4::text::jsonb, $5::text::jsonb, now(), now())
         RETURNING created_at, updated_at";
const JOB_EVENT: &str = "INSERT INTO inventory_import_batch_job_events (job_id, sequence, event_name, snapshot, created_at)
       SELECT $1, coalesce(max(sequence), 0) + 1, 'status', $2::text::jsonb, now()
       FROM inventory_import_batch_job_events WHERE job_id = $1
       RETURNING sequence";
const NOTIFY: &str = "SELECT pg_notify($1, $2)";
/// The work unit store's `enqueue`.
const UNITS: &str = "INSERT INTO inventory_import_batch_work_units (
           job_id, unit_id, unit_kind, state, payload, created_at, updated_at
         )
         SELECT $1, unit_id, unit_kind, 'queued', payload, now(), now()
         FROM jsonb_to_recordset($2::text::jsonb) AS unit(unit_id text, unit_kind text, payload jsonb)
         ON CONFLICT (job_id, unit_id) DO NOTHING";

/// What came of an export.
#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// Its check is queued, or was before.
    Queued,
    /// So far only rows of it are staged. The same export again goes on from there.
    Begun,
    /// A newer export already replaced it.
    Superseded,
    /// Inventory cannot read it, for this reason, which its marker keeps.
    Refused(String),
}

/// `ingestConnectorLiveSnapshot`: queues the check of one export and marks the
/// connection's older ones as replaced, in one transaction under the
/// connection's lock. Others after it clear away those whose checks are over, and the
/// last ends the checks still open. The same export again changes nothing, so an end
/// that is not confirmed is safe to repeat.
///
/// Rows are staged until `until` of the pass. An export of up to `PART` rows is staged in
/// the transaction that queues it: what is not done by then is `Error::Database`, with
/// nothing written. The rows of a larger one are staged before it, and stay. Each pass
/// stages at least one part, so every export comes to its check however large it is.
pub async fn check(
    steps: &mut Steps<'_>,
    export: &Export<'_>,
    until: Duration,
) -> Result<Outcome, Error> {
    let ids = [export.account, export.connection, export.snapshot];
    let named = ids.iter().all(|id| !id.is_empty() && js::trim(id) == *id);
    if !named || export.sequence < 1 || export.count == 0 {
        return Err(Error::Handler);
    }
    let until = Instant::now() + until.saturating_sub(steps.elapsed());
    let identity = export.identity();
    let ahead = if export.count > PART {
        stage_ahead(steps, export, &identity, until).await?
    } else {
        Ahead::Nothing
    };
    let staged = match ahead {
        Ahead::Begun => return Ok(Outcome::Begun),
        Ahead::All(staged) => Some(staged),
        Ahead::Nothing => None,
    };
    let outcome = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            ingest(handler, export, &identity, staged, until).await
        })
        .await?;
    // Deleting a large check takes long, so each goes by itself, and those left when one
    // fails or the time is up wait for the next export.
    for _ in 0..REMOVED {
        if Instant::now() >= until {
            break;
        }
        let cleared = steps
            .on(INVENTORY, async |handler: &mut Handler<'_>| {
                lock(handler, export).await?;
                let of: [&(dyn ToSql + Sync); 3] =
                    [&Some(export.account), &Some(export.connection), &1_i64];
                execute(handler, SHADOWS, &of).await
            })
            .await;
        match cleared {
            Ok(1..) => {}
            Err(Error::Lease) => return Err(Error::Lease),
            Ok(0) | Err(_) => break,
        }
    }
    // It waits for the row a worker is storing, which may wait for a marker the first holds.
    steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            let of: [&(dyn ToSql + Sync); 2] = [&Some(export.account), &Some(export.connection)];
            execute(handler, REPLACED, &of).await
        })
        .await?;
    Ok(outcome)
}

/// What is staged of an export before the transaction that queues its check.
enum Ahead {
    /// All of its rows.
    All(Staged),
    /// A part of them, and the time is up.
    Begun,
    /// Nothing, because that transaction will have no use for its rows.
    Nothing,
}

async fn stage_ahead(
    steps: &mut Steps<'_>,
    export: &Export<'_>,
    identity: &Identity,
    until: Instant,
) -> Result<Ahead, Error> {
    let location = steps
        .on(INVENTORY, async |handler: &mut Handler<'_>| {
            lock(handler, export).await?;
            if !waits(handler, export, identity).await? {
                return Ok(None);
            }
            location(handler, export.account).await.map(Some)
        })
        .await?;
    let Some(location) = location else {
        return Ok(Ahead::Nothing);
    };
    let Ok(staged) = export.staged(location.as_deref()) else {
        return Ok(Ahead::Nothing);
    };
    loop {
        let part = steps
            .on(INVENTORY, async |handler: &mut Handler<'_>| {
                stage_part(handler, export, identity, &staged).await
            })
            .await?;
        match part {
            None => return Ok(Ahead::Nothing),
            // It was all there, so this pass has done nothing yet.
            Some(part) if part.is_empty() => return Ok(Ahead::All(staged)),
            Some(_) if Instant::now() >= until => return Ok(Ahead::Begun),
            Some(part) if part.end == export.count => return Ok(Ahead::All(staged)),
            Some(_) => {}
        }
    }
}

/// Stages the next rows and says which those were. None when the export no longer waits
/// for its check, or something else is kept under its input's id.
async fn stage_part(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
    staged: &Staged,
) -> Result<Option<Range<usize>>, Error> {
    lock(handler, export).await?;
    if !waits(handler, export, identity).await? {
        return Ok(None);
    }
    let of: [&(dyn ToSql + Sync); 3] = [&identity.input, &export.account, &staged.hash];
    execute(handler, MOVED, &of).await?;
    if !head(handler, export, identity, staged).await? {
        return Ok(None);
    }
    let reached = rows(handler, REACHED, &[&identity.input]).await?;
    let reached: i32 = get(reached.first().ok_or(Error::State)?, 0)?;
    let reached = usize::try_from(reached).map_err(|_| Error::State)?;
    let part = reached..export.count.min(reached + PART);
    stage(handler, export, identity, staged, part.clone(), None).await?;
    Ok(Some(part))
}

/// Held to the end, and taken before any marker is read or written.
async fn lock(handler: &Handler<'_>, export: &Export<'_>) -> Result<(), Error> {
    let (account, connection) = (export.account, export.connection);
    let lock = format!("inventory-import-connector-shadow/{account}/{connection}");
    rows(handler, LOCK, &[&lock]).await.map(drop)
}

async fn waits(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
) -> Result<bool, Error> {
    let of: [&(dyn ToSql + Sync); 4] = [
        &export.account,
        &export.connection,
        &export.sequence,
        &identity.job,
    ];
    let found = rows(handler, WAITS, &of).await?;
    get(found.first().ok_or(Error::State)?, 0)
}

/// Any active location reads the rows, since the batch never moves stock.
async fn location(handler: &Handler<'_>, account: &str) -> Result<Option<String>, Error> {
    let found = rows(handler, LOCATION, &[&account]).await?;
    found.first().map(|row| get(row, 0)).transpose()
}

async fn ingest(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
    staged: Option<Staged>,
    until: Instant,
) -> Result<Outcome, Error> {
    let (account, connection) = (export.account, export.connection);
    lock(handler, export).await?;
    let marker: [&(dyn ToSql + Sync); 8] = [
        &identity.batch,
        &account,
        &connection,
        &export.snapshot,
        &export.sequence,
        &identity.job,
        &identity.input,
        &export.captured_at,
    ];
    execute(handler, MARK, &marker).await?;
    execute(handler, SUPERSEDE, &[&account, &connection]).await?;
    let marked = rows(handler, MARKED, &[&identity.batch, &account]).await?;
    let superseded = marked.first().map_or(Ok(true), |row| get(row, 0))?;
    Ok(if superseded {
        Outcome::Superseded
    } else if let Err(refusal) = queue(handler, export, identity, staged, until).await? {
        execute(handler, REFUSE, &[&identity.batch, &account, &refusal]).await?;
        Outcome::Refused(refusal)
    } else {
        Outcome::Queued
    })
}

/// `enqueueCreateBatchJob`. The inner error is what Inventory says of an export it
/// cannot read.
async fn queue(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
    ahead: Option<Staged>,
    until: Instant,
) -> Result<Result<(), String>, Error> {
    let account = export.account;
    let is_ahead = ahead.is_some();
    let staged = match ahead {
        Some(staged) => staged,
        None => match export.staged(location(handler, account).await?.as_deref()) {
            Ok(staged) => staged,
            Err(refusal) => return Ok(Err(refusal)),
        },
    };
    let same: [&(dyn ToSql + Sync); 5] = [
        &identity.job,
        &JOB_KIND,
        &account,
        &identity.batch,
        &identity.fingerprint,
    ];
    if let Some(job) = rows(handler, JOB_OF, &same).await?.first() {
        let (status, same): (&str, Option<bool>) = (get(job, 0)?, get(job, 1)?);
        if same != Some(true) {
            return Ok(Err(REUSED.into()));
        }
        if ["queued", "running"].contains(&status) {
            units(handler, export, identity).await?;
        }
        return Ok(Ok(()));
    }
    if !head(handler, export, identity, &staged).await? {
        return Ok(Err(INVALID.into()));
    }
    let all = 0..export.count;
    if is_ahead {
        let counted = rows(handler, COUNTED, &[&identity.input]).await?;
        let counted: i64 = get(counted.first().ok_or(Error::State)?, 0)?;
        if usize::try_from(counted) != Ok(all.end) {
            return Err(Error::State);
        }
    } else {
        stage(handler, export, identity, &staged, all, Some(until)).await?;
    }
    let batch: [&(dyn ToSql + Sync); 6] = [
        &identity.batch,
        &account,
        &SOURCE,
        &ADAPTER,
        &MODE,
        &staged.location,
    ];
    execute(handler, BATCH, &batch).await?;
    enqueue(handler, export, identity, &staged.hash).await?;
    units(handler, export, identity).await?;
    Ok(Ok(()))
}

/// Keeps what the input says of its rows. False when something else is kept under its id.
async fn head(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
    staged: &Staged,
) -> Result<bool, Error> {
    let count = i32::try_from(export.count).map_err(|_| Error::Handler)?;
    let header: [&(dyn ToSql + Sync); 8] = [
        &identity.input,
        &export.account,
        &staged.hash,
        &count,
        &SOURCE,
        &ADAPTER,
        &MODE,
        &staged.location,
    ];
    execute(handler, INPUT, &header).await?;
    Ok(!rows(handler, STAGED, &header).await?.is_empty())
}

/// Stages these rows, each with the hashes that prove it.
async fn stage(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
    staged: &Staged,
    these: Range<usize>,
    until: Option<Instant>,
) -> Result<(), Error> {
    for from in these.clone().step_by(PAGE) {
        if until.is_some_and(|until| Instant::now() >= until) {
            return Err(Error::Database);
        }
        let page = from..these.end.min(from + PAGE);
        let kept = page.map(|at| {
            let mut row = (export.row)(at)?.row(staged.location.as_deref())?;
            row["rowIndex"] = at.into();
            row["proof"] = staged.tree.proof(at);
            Some(row)
        });
        let kept: Value = kept.collect::<Option<Vec<_>>>().ok_or(Error::State)?.into();
        let kept = js::stringify(&kept);
        execute(handler, ROWS, &[&identity.input, &kept]).await?;
    }
    Ok(())
}

/// The job, its first event and the notification its readers wait for.
async fn enqueue(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
    hash: &str,
) -> Result<(), Error> {
    let (job, count) = (&identity.job, export.count);
    let payload = js::stringify(&json!({
        "batchId": identity.batch,
        "accountId": export.account,
        "idempotencyFingerprint": identity.fingerprint,
        "create": {
            "inputId": identity.input,
            "batchId": identity.batch,
            "snapshotVersion": 1,
            "snapshotHash": hash,
            "rowCount": count,
        },
    }));
    let progress = js::stringify(&queued(count));
    let context = js::stringify(&context(export.account));
    let values: [&(dyn ToSql + Sync); 5] = [job, &JOB_KIND, &payload, &progress, &context];
    let stored = rows(handler, JOB, &values).await?;
    let stored = stored.first().ok_or(Error::State)?;
    let time = |at: usize| iso_millis(get(stored, at)?).ok_or(Error::State);
    let event = js::stringify(&snapshot(job, count, &time(0)?, &time(1)?));
    let event = rows(handler, JOB_EVENT, &[job, &event]).await?;
    let sequence = get(event.first().ok_or(Error::State)?, 0)?;
    let envelope = js::stringify(&notification(job, sequence, &now()?));
    rows(handler, NOTIFY, &[&JOB_CHANNEL, &envelope])
        .await
        .map(drop)
}

/// `enqueueCreateWorkUnits`: one for each row that has none.
async fn units(
    handler: &Handler<'_>,
    export: &Export<'_>,
    identity: &Identity,
) -> Result<(), Error> {
    let mut units = String::from("[");
    for at in 0..export.count {
        let number = (export.row)(at).ok_or(Error::State)?.number;
        if at > 0 {
            units.push(',');
        }
        units.push_str(&js::stringify(&json!({
            "unit_id": number.to_string(),
            "unit_kind": UNIT_KIND,
            "payload": { "rowNumber": number },
        })));
    }
    units.push(']');
    execute(handler, UNITS, &[&identity.job, &units])
        .await
        .map(drop)
}

async fn execute(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<u64, Error> {
    let statement = handler.prepare(sql).await?;
    handler.execute(&statement, values).await
}

async fn rows(
    handler: &Handler<'_>,
    sql: &'static str,
    values: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let statement = handler.prepare(sql).await?;
    handler.query(&statement, values).await
}

fn get<'a, T: FromSql<'a>>(row: &'a Row, at: usize) -> Result<T, Error> {
    row.try_get(at).map_err(|_| Error::State)
}
