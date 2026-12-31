//! What an operator does about a batch of sets that are imported together: looks at it, stops it,
//! lets it go on, or tries one of its sets again. `scope-sync-batches/read-model/store.ts` and
//! `api/runtime.ts`.
//!
//! A change of a batch is one transaction that takes its sets before the batch itself, as the worker
//! does that carries it out.

use crate::{Stop, import_changes, imports, jobs, keys::Open, table::Row};
use catalog_source_observation_run_status::import_credits::is_refusal;
use chase_sets_api_mounts::{Answer, Caller, rows::unread};
use chase_sets_event_store::{Param, Pool, Session, Type};
use chase_sets_projection_runner::postgres::row::node_row;
use http::StatusCode;
use serde_json::{Value, json};
use std::collections::HashMap;

pub const ONE: &str = "/api/catalog/scope-sync-batches/{batchId}";
pub const CANCEL: &str = "/api/catalog/scope-sync-batches/{batchId}/cancel";
pub const RESUME: &str = "/api/catalog/scope-sync-batches/{batchId}/resume";
pub const RETRY: &str = "/api/catalog/scope-sync-batches/{batchId}/units/{scopeRecordId}/retry";
/// What a request says that belongs to a recorded count.
pub const MARKER: &str = "x-catalog-count-capture";

pub const NOT_FOUND: &str = "Scope Sync Batch was not found.";

const READ: &str = "SELECT batch_id, selection, budget, plan_fingerprint, preview, status, fast_no_op, created_at, updated_at, completed_at FROM catalog_scope_sync_batches WHERE batch_id = $1 AND event_context->'audit'->>'forAccountId' = $2 AND event_context->'audit'->>'performedByUserId' = $3";
const UNITS: &str = "SELECT u.scope_record_id, u.state, u.sync_run_id, u.provider_keys, u.attempt_count, u.error_message, u.updated_at, jsonb_array_length(run.result->'childJobs') AS provider_unit_count, jsonb_array_length(jsonb_path_query_array(run.result, '$.childJobs[*] ? (@.syncRunLinkState == \"reused-settled-child-job\")')) AS skipped_provider_unit_count FROM catalog_scope_sync_batch_units u LEFT JOIN catalog_source_observation_integration_durable_jobs run ON run.job_id = u.sync_run_id AND run.job_kind = 'catalog-sync-scope' WHERE u.batch_id = $1 ORDER BY u.ordinal ASC";

const STOP_UNITS: &str = "UPDATE catalog_scope_sync_batch_units SET state = 'cancelled', claim_owner_id = NULL, claimed_until = NULL, updated_at = now(), completed_at = now() WHERE batch_id = $1 AND state IN ('queued', 'running')";
/// Only one that has not ended meanwhile.
const STOP: &str = "UPDATE catalog_scope_sync_batches SET status = 'cancelled', updated_at = now(), completed_at = now() WHERE batch_id = $1 AND status IN ('queued', 'running')";
const RESUME_UNITS: &str = "UPDATE catalog_scope_sync_batch_units SET state = 'queued', sync_run_id = NULL, error_message = NULL, completed_at = NULL, updated_at = now() WHERE batch_id = $1 AND state = 'cancelled'";
/// Only one that nobody else has let go on meanwhile.
const GO_ON: &str = "UPDATE catalog_scope_sync_batches SET status = 'queued', completed_at = NULL, updated_at = now() WHERE batch_id = $1 AND status = 'cancelled'";
const RETRY_UNIT: &str = "UPDATE catalog_scope_sync_batch_units SET state = 'queued', sync_run_id = NULL, error_message = NULL, completed_at = NULL, updated_at = now() WHERE batch_id = $1 AND scope_record_id = $2 AND state IN ('failed', 'cancelled')";
const QUEUE: &str = "UPDATE catalog_scope_sync_batches SET status = 'queued', completed_at = NULL, updated_at = now() WHERE batch_id = $1";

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
        let Some(batch) = rows(db, READ, &binds).await?.pop() else {
            return Ok(None);
        };
        let units = rows(db, UNITS, &binds[..1]).await?;
        snapshot(&batch, &units).map(Some)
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
    db: &Pool,
    path: &str,
    (id, set): (&str, &str),
    caller: &Caller,
) -> Result<Answer, Stop> {
    let asked = Asked { id, caller };
    if path == CANCEL {
        let batch = asked.read(&mut db.session().await?).await?;
        let Some(batch) = batch else {
            return Ok(answer(None));
        };
        asked.stop_imports(db, &batch).await?;
    }
    let Open(mut db) = Open::begin(db).await?;
    let Some(batch) = asked.read(&mut db).await? else {
        db.rollback().await?;
        return Ok(answer(None));
    };
    let status = batch["status"].as_str().unwrap_or_default();
    let is_changed = match path {
        CANCEL if ["queued", "running"].contains(&status) => {
            asked.change(&mut db, STOP_UNITS).await?;
            asked.change(&mut db, STOP).await?;
            true
        }
        RESUME if status == "cancelled" => {
            asked.change(&mut db, RESUME_UNITS).await?;
            asked.change(&mut db, GO_ON).await?;
            true
        }
        RETRY => {
            let binds: [Param<'_>; 2] = [(&id, Type::TEXT), (&set, Type::TEXT)];
            let is_retried = db.execute(RETRY_UNIT, &binds).await? > 0;
            if is_retried {
                asked.change(&mut db, QUEUE).await?;
            }
            is_retried
        }
        _ => false,
    };
    let batch = if is_changed {
        asked.read(&mut db).await?
    } else {
        Some(batch)
    };
    db.commit().await?;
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
