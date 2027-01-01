//! What an operator does about a batch of sets that are imported together: looks at it, stops it,
//! lets it go on, or tries one of its sets again. `scope-sync-batches/read-model/store.ts` and
//! `api/runtime.ts`.
//!
//! A change of a batch is one transaction that takes the ledger of what is paid for, the batch and then
//! its sets, in that order, as the worker does that carries it out. So whoever starts a paid import, takes
//! a set up again or stores a batch sees what the one before it did.

use crate::{Stop, import_changes, imports, jobs, keys::Open, queue::context, table::Row};
use catalog_scope_sync_count_quote::{COUNT_LEDGER_LOCK_SQL, CountAccountSlot, count_ledger_lock};
use catalog_source_observation_run_status::import_credits::is_refusal;
use chase_sets_api_mounts::{Answer, Caller, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, Trace, Type, create_id};
use chase_sets_projection_runner::{js, postgres::row::node_row};
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

pub const ONE: &str = "/api/catalog/scope-sync-batches/{batchId}";
pub const CANCEL: &str = "/api/catalog/scope-sync-batches/{batchId}/cancel";
pub const RESUME: &str = "/api/catalog/scope-sync-batches/{batchId}/resume";
pub const RETRY: &str = "/api/catalog/scope-sync-batches/{batchId}/units/{scopeRecordId}/retry";

pub const NOT_FOUND: &str = "Scope Sync Batch was not found.";

const READ: &str = "SELECT batch_id, selection, budget, plan_fingerprint, preview, status, fast_no_op, created_at, updated_at, completed_at FROM catalog_scope_sync_batches WHERE batch_id = $1 AND event_context->'audit'->>'forAccountId' = $2 AND event_context->'audit'->>'performedByUserId' = $3";
const UNITS: &str = "SELECT u.scope_record_id, u.state, u.sync_run_id, u.provider_keys, u.attempt_count, u.error_message, u.updated_at, jsonb_array_length(run.result->'childJobs') AS provider_unit_count, jsonb_array_length(jsonb_path_query_array(run.result, '$.childJobs[*] ? (@.syncRunLinkState == \"reused-settled-child-job\")')) AS skipped_provider_unit_count FROM catalog_scope_sync_batch_units u LEFT JOIN catalog_source_observation_integration_durable_jobs run ON run.job_id = u.sync_run_id AND run.job_kind = 'catalog-sync-scope' WHERE u.batch_id = $1 ORDER BY u.ordinal ASC";

const STOP_UNITS: &str = "UPDATE catalog_scope_sync_batch_units SET state = 'cancelled', claim_owner_id = NULL, claimed_until = NULL, updated_at = now(), completed_at = now() WHERE batch_id = $1 AND state IN ('queued', 'running')";
/// Only one that has not ended meanwhile.
const STOP: &str = "UPDATE catalog_scope_sync_batches SET status = 'cancelled', updated_at = now(), completed_at = now() WHERE batch_id = $1 AND status IN ('queued', 'running')";
const RESUME_UNITS: &str = "UPDATE catalog_scope_sync_batch_units SET state = 'queued', sync_run_id = NULL, error_message = NULL, completed_at = NULL, updated_at = now() WHERE batch_id = $1 AND state = 'cancelled'";
/// Only one that nobody else has let go on meanwhile.
const GO_ON: &str = "UPDATE catalog_scope_sync_batches SET status = 'queued', completed_at = NULL, updated_at = now() WHERE batch_id = $1 AND status = 'cancelled'";
const RETRY_UNIT: &str = "UPDATE catalog_scope_sync_batch_units SET state = 'queued', sync_run_id = NULL, error_message = NULL, completed_at = NULL, updated_at = now() WHERE batch_id = $1 AND scope_record_id = $2";
const QUEUE: &str = "UPDATE catalog_scope_sync_batches SET status = 'queued', completed_at = NULL, updated_at = now() WHERE batch_id = $1";

/// The last that completed of the same plan.
const COMPLETED: &str = "SELECT batch_id, selection, budget, plan_fingerprint, preview, status, fast_no_op, created_at, updated_at, completed_at FROM catalog_scope_sync_batches WHERE plan_fingerprint = $1 AND status = 'completed' AND event_context->'audit'->>'forAccountId' = $2 AND event_context->'audit'->>'performedByUserId' = $3 ORDER BY completed_at DESC LIMIT 1";
/// What a preview to import sets again has started already, or found under way.
const AGAIN: &str = "SELECT batch_id, selection, budget, plan_fingerprint, preview, status, fast_no_op, created_at, updated_at, completed_at FROM catalog_scope_sync_batches WHERE plan_fingerprint = $1 AND preview->>'importAgain' = 'true' AND event_context->'audit'->>'forAccountId' = $2 AND event_context->'audit'->>'performedByUserId' = $3 AND (preview->>'confirmedPreviewAt' = $4::text OR status IN ('queued', 'running') OR completed_at >= $4::text::timestamptz) ORDER BY (preview->>'confirmedPreviewAt' = $4::text) DESC NULLS LAST, created_at DESC LIMIT 1";
/// What its caller has under way of the same plan: `findUnderWay`.
const UNDER_WAY: &str = "SELECT batch_id, selection, budget, plan_fingerprint, preview, status, fast_no_op, created_at, updated_at, completed_at FROM catalog_scope_sync_batches WHERE plan_fingerprint = $1 AND status IN ('queued', 'running') AND event_context->'audit'->>'forAccountId' = $2 AND event_context->'audit'->>'performedByUserId' = $3 ORDER BY created_at, batch_id LIMIT 1";
const HOLD: &str = "SELECT 1 FROM catalog_scope_sync_batches WHERE batch_id = $1 FOR UPDATE";

/// Every Scrydex import that has not ended, and the batch that started it: the one its run names. A run
/// stored before runs did is of the batch that is linked to it, else of the last one with the set that was
/// there before the run.
macro_rules! paid_imports {
    ($before:literal, $after:literal) => {
        concat!(
            $before,
            "SELECT job.job_id, batch.batch_id, batch.scope_record_id, job.payload->'scope'->>'ingestionUnitKey' AS unit_key FROM catalog_source_observation_integration_durable_jobs job JOIN catalog_source_observation_integration_durable_jobs run ON run.job_id = job.payload->>'syncRunId' AND run.job_kind = 'catalog-sync-scope' CROSS JOIN LATERAL (SELECT unit.batch_id, unit.scope_record_id FROM catalog_scope_sync_batch_units unit JOIN catalog_scope_sync_batches starter ON starter.batch_id = unit.batch_id WHERE unit.scope_record_id = run.payload->'scope'->'reference'->>'scopeRecordId' AND CASE WHEN run.payload ? 'batchId' THEN unit.batch_id = run.payload->>'batchId' ELSE starter.created_at <= run.created_at END AND unit.plan->'participationPreview'->'units' @> jsonb_build_array(jsonb_build_object('unitKey', job.payload->'scope'->'ingestionUnitKey', 'selected', true)) ORDER BY (unit.sync_run_id = run.job_id) IS TRUE DESC, starter.created_at DESC LIMIT 1) AS batch WHERE job.job_kind = 'import' AND job.status IN ('queued', 'running') AND lower(btrim(job.payload->'scope'->>'provider')) = 'scrydex'",
            $after
        )
    };
}
/// The paid imports of a batch, also one that it does not know of yet.
const PAID_IMPORTS: &str = paid_imports!("SELECT job_id FROM (", ") AS import WHERE batch_id = $1");
/// Whether one of them still runs, of a set or of any: `refuseWhileImporting`.
const IMPORTING: &str = paid_imports!(
    "SELECT 1 FROM (",
    ") AS import WHERE batch_id = $1 AND ($2::text IS NULL OR scope_record_id = $2) LIMIT 1"
);
/// Another batch, of any operator, that holds a paid unit of a set that this one still has to import: it
/// has not ended, or an import it started has not.
const OVERLAP: &str = paid_imports!(
    "WITH own AS (SELECT unit.scope_record_id, paid->>'unitKey' AS unit_key FROM catalog_scope_sync_batch_units unit CROSS JOIN LATERAL jsonb_array_elements(unit.plan->'participationPreview'->'units') AS paid WHERE unit.batch_id = $1 AND unit.state = 'queued' AND ($2::text IS NULL OR unit.scope_record_id = $2) AND paid->'selected' = 'true'::jsonb AND lower(paid->>'providerKey') = 'scrydex'), import AS MATERIALIZED (",
    ") SELECT holder.batch_id FROM own JOIN catalog_scope_sync_batch_units other ON other.scope_record_id = own.scope_record_id AND other.batch_id <> $1 AND other.plan->'participationPreview'->'units' @> jsonb_build_array(jsonb_build_object('unitKey', own.unit_key, 'selected', true)) JOIN catalog_scope_sync_batches holder ON holder.batch_id = other.batch_id WHERE holder.status IN ('queued', 'running') OR EXISTS (SELECT FROM import WHERE import.batch_id = holder.batch_id AND import.scope_record_id = own.scope_record_id AND import.unit_key = own.unit_key) ORDER BY holder.created_at, holder.batch_id LIMIT 1"
);
const LOCK: &str = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";
const ADD: &str = "INSERT INTO catalog_scope_sync_batches ( batch_id, selection, budget, plan_fingerprint, preview, status, event_context ) VALUES ($1, $2::jsonb, $3::jsonb, $4, $5::jsonb, 'queued', $6::jsonb)";
const ADD_UNITS: &str = "INSERT INTO catalog_scope_sync_batch_units ( batch_id, scope_record_id, ordinal, plan, provider_keys ) SELECT $1, unit->>'scopeRecordId', (unit->>'ordinal')::integer, unit->'plan', ARRAY(SELECT jsonb_array_elements_text(unit->'providerKeys')) FROM jsonb_array_elements($2::jsonb) AS unit";

const STATES: [&str; 5] = ["queued", "running", "completed", "failed", "cancelled"];

fn unit(row: &Row) -> Value {
    let count = |name: &str| {
        let counted = &row[name];
        if counted.is_null() {
            json!(0)
        } else {
            counted.clone()
        }
    };
    json!({
        "scopeRecordId": row["scope_record_id"],
        "state": row["state"],
        "syncRunId": row["sync_run_id"],
        "providerKeys": row["provider_keys"],
        "attemptCount": row["attempt_count"],
        "errorMessage": row["error_message"],
        "updatedAt": row["updated_at"],
        "providerUnitCount": count("provider_unit_count"),
        "skippedProviderUnitCount": count("skipped_provider_unit_count"),
    })
}

/// The providers that failed for as many sets as the batch allows, which are not asked again. One that
/// was not asked, for want of credits, did not fail.
fn given_up(units: &[Value], allowed: &Value) -> Vec<String> {
    let mut failed: HashMap<&str, u32> = HashMap::new();
    let has_failed = |unit: &&Value| {
        unit["state"] == "failed" && !unit["errorMessage"].as_str().is_some_and(is_refusal)
    };
    for unit in units.iter().filter(has_failed) {
        let keys = unit["providerKeys"].as_array().into_iter().flatten();
        for key in keys.filter_map(Value::as_str) {
            *failed.entry(key).or_default() += 1;
        }
    }
    let allowed = allowed.as_f64().unwrap_or(f64::INFINITY);
    failed.retain(|_, times| f64::from(*times) >= allowed);
    let mut keys: Vec<String> = failed.into_keys().map(str::to_owned).collect();
    keys.sort_by(|one, other| one.encode_utf16().cmp(other.encode_utf16()));
    keys
}

/// `ScopeSyncBatchSnapshot`.
fn snapshot(batch: &Row, units: &[Row]) -> Result<Value, Stop> {
    let units: Vec<Value> = units.iter().map(unit).collect();
    let budget = jobs::read(&batch["budget"])?;
    let mut counts = json!({});
    for state in STATES {
        counts[state] = units
            .iter()
            .filter(|unit| unit["state"] == state)
            .count()
            .into();
    }
    Ok(json!({
        "batchId": batch["batch_id"],
        "selection": jobs::read(&batch["selection"])?,
        "budget": budget,
        "planFingerprint": batch["plan_fingerprint"],
        "preview": jobs::read(&batch["preview"])?,
        "status": batch["status"],
        "fastNoOp": batch["fast_no_op"],
        "circuitOpenProviders": given_up(&units, &budget["providerFailureThreshold"]),
        "counts": counts,
        "units": units,
        "createdAt": batch["created_at"],
        "updatedAt": batch["updated_at"],
        "completedAt": batch["completed_at"],
    }))
}

struct Asked<'a> {
    id: &'a str,
    caller: &'a Caller,
}

impl Asked<'_> {
    /// The batch, when it is the caller's.
    async fn read(&self, db: &mut Session) -> Result<Option<Value>, Stop> {
        let binds: [Param<'_>; 3] = [
            (&self.id, Type::TEXT),
            (&self.caller.account_id, Type::TEXT),
            (&self.caller.user_id, Type::TEXT),
        ];
        found(db, READ, &binds).await
    }

    async fn change(&self, db: &mut Session, sql: &str) -> Result<u64, Stop> {
        Ok(db.execute(sql, &[(&self.id, Type::TEXT)]).await?)
    }

    /// Stops the imports of the sets that are under way. One that has ended meanwhile, or that cannot
    /// be stopped, does not keep the batch from being stopped.
    async fn stop_imports(&self, db: &Pool, batch: &Value) -> Result<(), Stop> {
        let units = batch["units"].as_array().into_iter().flatten();
        for unit in units.filter(|unit| unit["state"] == "running") {
            let Some(run) = unit["syncRunId"].as_str().filter(|id| !id.is_empty()) else {
                continue;
            };
            let run = imports::run(db, run, self.caller).await?;
            let children = run.as_ref().and_then(|run| run["childJobs"].as_array());
            for child in children.into_iter().flatten() {
                let is_open = ["queued", "running", "stale"]
                    .contains(&child["status"].as_str().unwrap_or_default());
                let id = child["childJobId"]
                    .as_str()
                    .filter(|id| is_open && !id.is_empty());
                if let Some(id) = id {
                    let _ =
                        import_changes::command(db, import_changes::CANCEL, id, self.caller).await;
                }
            }
        }
        Ok(())
    }
}

/// The batch that a statement finds, with its sets.
async fn found(db: &mut Session, sql: &str, binds: &[Param<'_>]) -> Result<Option<Value>, Stop> {
    let Some(batch) = rows(db, sql, binds).await?.pop() else {
        return Ok(None);
    };
    let id = batch["batch_id"].as_str().ok_or_else(unread)?;
    let units = rows(db, UNITS, &[(&id, Type::TEXT)]).await?;
    snapshot(&batch, &units).map(Some)
}

/// The caller's last batch of this plan that completed, as what a confirmation of it comes to.
pub async fn completed(
    db: &mut Session,
    fingerprint: &str,
    caller: &Caller,
) -> Result<Option<Value>, Stop> {
    let binds: [Param<'_>; 3] = [
        (&fingerprint, Type::TEXT),
        (&caller.account_id, Type::TEXT),
        (&caller.user_id, Type::TEXT),
    ];
    let mut batch = found(db, COMPLETED, &binds).await?;
    if let Some(batch) = &mut batch {
        batch["fastNoOp"] = true.into();
    }
    Ok(batch)
}

/// Until this transaction ends, nobody else imports the sets of this plan again for the account.
pub async fn lock(db: &mut Session, fingerprint: &str, caller: &Caller) -> Result<(), Stop> {
    let key = format!("catalog-import-again:{}:{fingerprint}", caller.account_id);
    db.query(LOCK, &[(&key, Type::TEXT)]).await?;
    Ok(())
}

/// The batch that a preview of this time, to import sets again, has started already, or the one of the same
/// plan that was under way when it was made.
pub async fn importing_again(
    db: &mut Session,
    (fingerprint, previewed_at): (&str, &str),
    caller: &Caller,
) -> Result<Option<Value>, Stop> {
    let binds: [Param<'_>; 4] = [
        (&fingerprint, Type::TEXT),
        (&caller.account_id, Type::TEXT),
        (&caller.user_id, Type::TEXT),
        (&previewed_at, Type::TEXT),
    ];
    found(db, AGAIN, &binds).await
}

/// The batch of this plan that its caller has under way, which a repeated confirmation is told.
pub async fn under_way(
    db: &mut Session,
    fingerprint: &str,
    caller: &Caller,
) -> Result<Option<Value>, Stop> {
    let binds: [Param<'_>; 3] = [
        (&fingerprint, Type::TEXT),
        (&caller.account_id, Type::TEXT),
        (&caller.user_id, Type::TEXT),
    ];
    found(db, UNDER_WAY, &binds).await
}

/// Until this transaction ends, nobody else stores a batch, takes one up again or starts a paid import
/// for this environment: `lockCountHeadroom`.
pub async fn lock_ledger(db: &mut Session, environment: &str) -> Result<(), Stop> {
    /// The Catalog's one revision of the account, `countAccountRevision`.
    const REVISION: &str = "runtime";
    let slot = CountAccountSlot::from_configuration(environment, REVISION);
    let key = count_ledger_lock(&slot);
    db.query(COUNT_LEDGER_LOCK_SQL, &[(&key, Type::TEXT)])
        .await?;
    Ok(())
}

/// What an operator is told when another batch still imports one of the sets from a paid provider, or this
/// one set. Each batch has its own limit of credits, so a set is imported by one at a time.
pub async fn overlap(
    db: &mut Session,
    id: &str,
    set: Option<&str>,
) -> Result<Option<Answer>, Stop> {
    let binds: [Param<'_>; 2] = [(&id, Type::TEXT), (&set, Type::TEXT)];
    let holder = rows(db, OVERLAP, &binds).await?.pop();
    let Some(holder) = holder else {
        return Ok(None);
    };
    Ok(Some(held(holder["batch_id"].as_str().ok_or_else(unread)?)))
}

fn held(holder: &str) -> Answer {
    let told = json!({ "error": {
        "code": "scope_sync_batch_overlap",
        "message": still_importing(holder),
        "batchId": holder,
    } });
    Answer::new(StatusCode::CONFLICT, told)
}

pub fn still_importing(holder: &str) -> String {
    format!(
        "Scope Sync Batch {holder} is still importing one of these sets from Scrydex. Wait until it has finished, or cancel it first."
    )
}

/// Stores a batch that the workers carry out, in the transaction that `db` has open, and tells it.
pub async fn add(
    db: &mut Session,
    caller: &Caller,
    trace: Option<&Trace>,
    preview: &Value,
    plans: &[&Value],
) -> Result<Value, Stop> {
    let id = create_id("job");
    let kept = [
        js::stringify(&preview["selection"]),
        js::stringify(&preview["budget"]),
        js::stringify(preview),
        js::stringify(&context(caller, trace)),
    ];
    let fingerprint = preview["planFingerprint"].as_str().ok_or_else(unread)?;
    let batch: [Param<'_>; 6] = [
        (&id, Type::TEXT),
        (&kept[0], Type::TEXT),
        (&kept[1], Type::TEXT),
        (&fingerprint, Type::TEXT),
        (&kept[2], Type::TEXT),
        (&kept[3], Type::TEXT),
    ];
    db.execute(ADD, &batch).await?;
    if !plans.is_empty() {
        let units = plans.iter().enumerate().map(|(ordinal, plan)| {
            json!({
                "scopeRecordId": plan["scopeRecordId"],
                "ordinal": ordinal,
                "plan": plan,
                "providerKeys": plan["providerKeys"],
            })
        });
        let units = js::stringify(&units.collect());
        db.execute(ADD_UNITS, &[(&id, Type::TEXT), (&units, Type::TEXT)])
            .await?;
    }
    let stored = Asked { id: &id, caller }.read(db).await?;
    Ok(stored.ok_or_else(unread)?)
}

async fn rows(db: &mut Session, sql: &str, binds: &[Param<'_>]) -> Result<Vec<Row>, Stop> {
    let rows = db.query(sql, binds).await?;
    let rows: Result<Vec<Row>, _> = rows.iter().map(node_row).collect();
    Ok(rows.map_err(|_| unread())?)
}

fn answer(batch: Option<Value>) -> Answer {
    match batch {
        Some(batch) => Answer::ok(batch),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", NOT_FOUND),
    }
}

pub async fn one(db: &Pool, id: &str, caller: &Caller) -> Result<Answer, Stop> {
    let batch = Asked { id, caller };
    Ok(answer(batch.read(&mut db.session().await?).await?))
}

/// Each of the three. A batch that already is what its operator asks for is told as it is.
pub async fn command(
    pool: &Pool,
    environment: &str,
    path: &str,
    (id, set): (&str, &str),
    caller: &Caller,
) -> Result<Answer, Stop> {
    let asked = Asked { id, caller };
    if path == CANCEL {
        let batch = asked.read(&mut pool.session().await?).await?;
        let Some(batch) = batch else {
            return Ok(answer(None));
        };
        asked.stop_imports(pool, &batch).await?;
    }
    let Open(mut db) = Open::begin(pool).await?;
    lock_ledger(&mut db, environment).await?;
    db.query(HOLD, &[(&id, Type::TEXT)]).await?;
    let Some(batch) = asked.read(&mut db).await? else {
        db.rollback().await?;
        return Ok(answer(None));
    };
    let status = batch["status"].as_str().unwrap_or_default();
    let is_cancelled = status == "cancelled";
    // A set is not started again while an import that was asked for it still runs: the new one could be paid
    // for as well. Of a cancelled batch no set is, because its imports stop on finding it cancelled.
    let is_retriable = |unit: &Value| {
        unit["scopeRecordId"] == set && (unit["state"] == "failed" || unit["state"] == "cancelled")
    };
    let reopens = match path {
        RESUME => is_cancelled,
        RETRY => batch["units"]
            .as_array()
            .is_some_and(|units| units.iter().any(is_retriable)),
        _ => false,
    };
    let of = (!is_cancelled).then_some(set);
    let binds: [Param<'_>; 2] = [(&id, Type::TEXT), (&of, Type::TEXT)];
    if reopens && !rows(&mut db, IMPORTING, &binds).await?.is_empty() {
        db.rollback().await?;
        return Ok(held(id));
    }
    let is_changed = match path {
        CANCEL if ["queued", "running"].contains(&status) => {
            asked.change(&mut db, STOP_UNITS).await?;
            asked.change(&mut db, STOP).await?;
            true
        }
        RESUME if reopens => {
            asked.change(&mut db, RESUME_UNITS).await?;
            asked.change(&mut db, GO_ON).await?;
            true
        }
        RETRY if reopens => {
            let binds: [Param<'_>; 2] = [(&id, Type::TEXT), (&set, Type::TEXT)];
            db.execute(RETRY_UNIT, &binds).await?;
            asked.change(&mut db, QUEUE).await?;
            true
        }
        _ => false,
    };
    let batch = if is_changed {
        asked.read(&mut db).await?
    } else {
        Some(batch)
    };
    if path != CANCEL {
        // Of a batch that goes on each of its sets counts, of one set that is tried again only that one.
        let set = (path == RETRY).then_some(set);
        if let Some(refused) = overlap(&mut db, id, set).await? {
            db.rollback().await?;
            return Ok(refused);
        }
        db.commit().await?;
        return Ok(answer(batch));
    }
    // No import starts for the batch from here on. One that started before, while its set was not linked
    // to its run yet, is among these. Read later, one that the batch started once it went on could be too.
    let started = rows(&mut db, PAID_IMPORTS, &[(&id, Type::TEXT)]).await?;
    db.commit().await?;
    drop(db);
    for import in &started {
        let import = import["job_id"].as_str().ok_or_else(unread)?;
        // It may have ended meanwhile.
        let _ = import_changes::command(pool, import_changes::CANCEL, import, caller).await;
    }
    Ok(answer(batch))
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalog_source_observation_run_status::import_credits;

    fn row(values: Value) -> Row {
        values.as_object().unwrap().clone()
    }

    fn set(id: &str, state: &str, keys: &[&str]) -> Row {
        row(json!({
            "scope_record_id": id, "state": state, "sync_run_id": null, "provider_keys": keys, "attempt_count": 1,
            "error_message": null, "updated_at": "2026-01-02T03:04:05.678Z",
            "provider_unit_count": null, "skipped_provider_unit_count": 2,
        }))
    }

    fn batch(budget: Value) -> Row {
        row(json!({
            "batch_id": "job_1", "selection": "{\"mode\":\"ids\"}", "budget": budget, "plan_fingerprint": "f",
            "preview": { "z": 1, "a": 2 }, "status": "running", "fast_no_op": false,
            "created_at": "a", "updated_at": "b", "completed_at": null,
        }))
    }

    #[test]
    fn a_batch_tells_its_sets_and_how_many_of_them_are_where() {
        let units = [
            set("ref_1", "failed", &["b", "a"]),
            set("ref_2", "queued", &["a"]),
        ];
        let told = snapshot(&batch(json!({ "providerFailureThreshold": 1 })), &units).unwrap();
        assert_eq!(
            told["counts"],
            json!({ "queued": 1, "running": 0, "completed": 0, "failed": 1, "cancelled": 0 })
        );
        assert_eq!(told["circuitOpenProviders"], json!(["a", "b"]));
        assert_eq!(told["selection"], json!({ "mode": "ids" }));
        assert_eq!(told["units"][0]["providerUnitCount"], 0);
        assert_eq!(told["units"][0]["skippedProviderUnitCount"], 2);
        assert_eq!(
            serde_json::to_string(&told["preview"]).unwrap(),
            r#"{"z":1,"a":2}"#
        );
    }

    #[test]
    fn a_provider_is_given_up_once_it_failed_often_enough() {
        let units = [
            unit(&set("1", "failed", &["a", "b"])),
            unit(&set("2", "failed", &["a"])),
            unit(&set("3", "cancelled", &["b"])),
        ];
        assert_eq!(given_up(&units, &json!(2)), ["a"]);
        assert_eq!(given_up(&units, &json!(3)), [""; 0]);
        assert_eq!(given_up(&units, &Value::Null), [""; 0]);
    }

    #[test]
    fn a_provider_that_was_not_asked_for_want_of_credits_did_not_fail() {
        let failed = |id: &str, why: &str| {
            let mut row = set(id, "failed", &["a"]);
            row.insert("error_message".into(), json!(why));
            unit(&row)
        };
        let units = [
            failed("1", import_credits::MONTH_UNKNOWN),
            failed("2", &import_credits::over_batch(9, 5, 1)),
            failed("3", &import_credits::over_month(9, 5)),
            failed("4", "No answer."),
        ];
        assert_eq!(given_up(&units, &json!(1)), ["a"]);
        assert_eq!(given_up(&units, &json!(2)), [""; 0]);
    }
}
