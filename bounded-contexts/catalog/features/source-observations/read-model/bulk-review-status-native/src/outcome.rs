use super::{InvalidJob, Owner, ReadStage, read::Read, read_json, status_from_row};
use serde_json::{Value, json};

pub const OUTCOME_EVENTS_SQL: &str = concat!(
    "SELECT sequence, event_name, snapshot, created_at\n",
    "         FROM catalog_source_observation_bulk_review_job_events\n",
    "         WHERE job_id = $1\n",
    "           AND sequence > $2\n",
    "         ORDER BY sequence ASC\n",
    "         LIMIT 100",
);

pub fn admitted_events(
    owner: Owner<'_>,
    job_id: &str,
    row: &Value,
) -> Result<Option<Read>, InvalidJob> {
    Ok(status_from_row(ReadStage::Observation, owner, row)?
        .filter(|job| job["action"] == "promote" && job["jobId"] == job_id)
        .map(|_| Read::outcome_events(job_id)))
}

fn promotion_result(result: &Value) -> Result<Option<&Value>, InvalidJob> {
    match result {
        Value::Object(fields) => Ok(fields.contains_key("promoted").then_some(result)),
        Value::Array(_) | Value::Null | Value::Bool(false) => Ok(None),
        Value::String(text) if text.is_empty() => Ok(None),
        Value::Number(number) if number.as_f64() == Some(0.0) => Ok(None),
        _ => Err(InvalidJob::StoredRecord),
    }
}

fn count(result: Option<&Value>, key: &str) -> Result<Option<f64>, InvalidJob> {
    result
        .and_then(|value| value.get(key))
        .filter(|value| !value.is_null())
        .map(|value| value.as_f64().ok_or(InvalidJob::StoredRecord))
        .transpose()
}

/// Pick the last terminal promotion snapshot from the first stored event page,
/// not the current status or result from the job row.
pub fn terminal_promotion(job_id: &str, rows: &[Value]) -> Result<Option<Value>, InvalidJob> {
    // The incumbent store decodes the full page before searching it backwards.
    let snapshots = rows
        .iter()
        .map(|row| read_json(&row["snapshot"]))
        .collect::<Result<Vec<_>, _>>()?;
    for (row, snapshot) in rows.iter().zip(snapshots).rev() {
        if snapshot.is_null() {
            return Err(InvalidJob::StoredRecord);
        }
        let status = snapshot["status"].as_str();
        if snapshot["action"] != "promote" || !matches!(status, Some("completed" | "failed")) {
            continue;
        }
        let result = promotion_result(&snapshot["result"])?;
        let requested = count(result, "requested")?
            .or_else(|| snapshot["progress"]["total"].as_f64())
            .ok_or(InvalidJob::StoredRecord)?;
        let promoted = count(result, "promoted")?.unwrap_or(0.0);
        let skipped = count(result, "skipped")?.unwrap_or(0.0);
        let recorded_failed = count(result, "failed")?.unwrap_or(0.0);
        let failed = if status == Some("failed") || result.is_none() {
            recorded_failed.max(requested - promoted - skipped)
        } else {
            recorded_failed
        };
        let terminal_state = if status == Some("failed") || (failed > 0.0 && promoted == 0.0) {
            "failed"
        } else if failed > 0.0 {
            "partial"
        } else {
            "completed"
        };
        let sequence = row["sequence"]
            .as_i64()
            .or_else(|| row["sequence"].as_str()?.parse().ok())
            .ok_or(InvalidJob::StoredRecord)?;
        let recorded_at = row["created_at"].as_str().ok_or(InvalidJob::StoredRecord)?;
        let outcomes = result
            .and_then(|value| value.get("outcomes"))
            .filter(|value| !value.is_null())
            .cloned()
            .unwrap_or_else(|| json!([]));
        let mut outcome = json!({
            "outcomeId": format!("{job_id}:{sequence}"),
            "jobId": job_id,
            "eventSequence": sequence,
            "terminalState": terminal_state,
            "requested": requested,
            "promoted": promoted,
            "skipped": skipped,
            "failed": failed,
            "outcomes": outcomes,
            "recordedAt": recorded_at,
        });
        if let Some(message) = snapshot.get("errorMessage") {
            outcome["errorMessage"] = message.clone();
        }
        return Ok(Some(outcome));
    }
    Ok(None)
}
