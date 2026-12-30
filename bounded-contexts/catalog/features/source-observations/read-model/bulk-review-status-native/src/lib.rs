//! Status reads for Catalog Source Observation and Merge Candidate bulk jobs.
//! Host permissions and the tenant/account/user context are resolved upstream.

mod application_result;
#[cfg(test)]
mod cancellation_tests;
pub mod list;
pub mod outcome;
pub mod read;

use serde_json::{Map, Value, json};

pub const STATUS_SQL: &str = concat!(
    "SELECT \n",
    "  job_id,\n  job_kind,\n  status,\n  payload,\n  progress,\n  result,\n",
    "  error_message,\n  event_context,\n  claim_owner_id,\n  claimed_until,\n",
    "  attempt_count,\n  next_eligible_at,\n  created_at,\n  started_at,\n",
    "  completed_at,\n  updated_at\n\n",
    "         FROM catalog_source_observation_bulk_review_jobs\n",
    "         WHERE job_id = $1",
);

/// Durable jobs have no cancelled state. An operator's cancel of a candidate
/// job is stored as a failed job with this message.
const OPERATOR_CANCELLED: &str = "Operator cancelled candidate review job.";

fn public_job(mut shape: Map<String, Value>, row: &Value, progress: Value, result: Value) -> Value {
    shape.extend([
        ("jobId".to_owned(), row["job_id"].clone()),
        ("status".to_owned(), row["status"].clone()),
        ("progress".to_owned(), progress),
        ("result".to_owned(), result),
        ("errorMessage".to_owned(), row["error_message"].clone()),
        ("createdAt".to_owned(), row["created_at"].clone()),
        ("startedAt".to_owned(), row["started_at"].clone()),
        ("completedAt".to_owned(), row["completed_at"].clone()),
        ("updatedAt".to_owned(), row["updated_at"].clone()),
    ]);
    Value::Object(shape)
}

/// A Merge Candidate job as both the status and the list readers show it.
fn candidate_job(
    kind: &str,
    row: &Value,
    payload: &Value,
    progress: Value,
    result: Value,
) -> Result<Value, InvalidJob> {
    let shape = candidate(kind, payload, &result)?;
    let cancellation = operator_cancellation(row, &progress)?;
    let mut job = public_job(shape, row, progress, result);
    if let Some(cancellation) = cancellation {
        job["status"] = json!("cancelled");
        job["errorMessage"] = Value::Null;
        job["cancellation"] = cancellation;
    }
    Ok(job)
}

fn operator_cancellation(row: &Value, progress: &Value) -> Result<Option<Value>, InvalidJob> {
    if row["status"] != "failed" || row["error_message"] != OPERATOR_CANCELLED {
        return Ok(None);
    }
    let progress = progress.as_object().ok_or(InvalidJob::StoredRecord)?;
    let count = |key: &str| {
        progress
            .get(key)
            .map(|count| count.as_i64().ok_or(InvalidJob::StoredRecord))
            .transpose()
    };
    let (done, total) = (count("completed")?, count("total")?);
    // Without a stored count the incumbent omits `done` or answers null for `left`.
    let left = total
        .zip(done)
        .map(|(total, done)| total.saturating_sub(done).max(0));
    let mut cancellation = Map::from_iter([("left".to_owned(), json!(left))]);
    if let Some(done) = done {
        cancellation.insert("done".to_owned(), json!(done));
    }
    Ok(Some(Value::Object(cancellation)))
}

#[derive(Clone, Copy)]
pub struct Owner<'a> {
    pub tenant: &'a str,
    pub account: &'a str,
    pub user: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadStage {
    Observation,
    MergeCandidate,
}

#[derive(Debug, PartialEq, Eq)]
pub enum InvalidJob {
    StoredRecord,
    ApplicationDiscriminator,
    ApplicationResult,
}

/// The SQL reader must return the first row for the bound ID, with timestamps
/// in the incumbent driver wire representation (Date values become ISO strings).
/// A miss on the first read asks the same store for the second family; do not
/// reuse a stale row or fall through after a read/decoding error.
pub fn read_status<E: From<InvalidJob>>(
    id: &str,
    owner: Owner<'_>,
    mut load: impl FnMut(ReadStage, &'static str, [&str; 1]) -> Result<Option<Value>, E>,
) -> Result<Option<Value>, E> {
    for stage in [ReadStage::Observation, ReadStage::MergeCandidate] {
        if let Some(row) = load(stage, STATUS_SQL, [id])?
            && let Some(job) = status_from_row(stage, owner, &row)?
        {
            return Ok(Some(job));
        }
    }
    Ok(None)
}

/// Async adapters may use the same two decoders after awaiting each read.
pub fn status_from_row(
    stage: ReadStage,
    owner: Owner<'_>,
    row: &Value,
) -> Result<Option<Value>, InvalidJob> {
    let kind = row["job_kind"].as_str().ok_or(InvalidJob::StoredRecord)?;
    let payload = read_json(&row["payload"])?;
    let progress = read_json(&row["progress"])?;
    let result = read_json(&row["result"])?;
    let context = read_json(&row["event_context"])?;
    let context_matches = context["tenantId"].as_str() == Some(owner.tenant)
        && context["audit"]["forAccountId"].as_str() == Some(owner.account)
        && context["audit"]["performedByUserId"].as_str() == Some(owner.user);
    if !context_matches {
        return Ok(None);
    }
    let (progress, result) = (progress.into_owned(), result.into_owned());
    let job = match (stage, kind) {
        (ReadStage::Observation, "promote" | "reject" | "defer" | "reapply") => {
            public_job(observation(payload.as_ref())?, row, progress, result)
        }
        (
            ReadStage::MergeCandidate,
            "merge-candidate-promote"
            | "merge-candidate-defer"
            | "merge-candidate-promote-application-v1",
        ) => candidate_job(kind, row, payload.as_ref(), progress, result)?,
        _ => return Ok(None),
    };
    Ok(Some(job))
}

fn trim_js(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

fn read_json(value: &Value) -> Result<std::borrow::Cow<'_, Value>, InvalidJob> {
    match value {
        Value::String(text) => serde_json::from_str(text)
            .map(std::borrow::Cow::Owned)
            .map_err(|_| InvalidJob::StoredRecord),
        _ => Ok(std::borrow::Cow::Borrowed(value)),
    }
}

fn stored_fields(payload: &Value, keys: &[&str]) -> Result<Map<String, Value>, InvalidJob> {
    let object = payload.as_object().ok_or(InvalidJob::StoredRecord)?;
    Ok(keys
        .iter()
        .filter_map(|key| {
            object
                .get(*key)
                .map(|value| ((*key).to_owned(), value.clone()))
        })
        .collect())
}

/// `normalizeBulkJobScope`
pub fn normalized_scope(scope: &Value) -> Result<Map<String, Value>, InvalidJob> {
    let scope = scope.as_object().ok_or(InvalidJob::StoredRecord)?;
    let trim = |key: &str| -> Result<Option<&str>, InvalidJob> {
        match scope.get(key) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::String(text)) => {
                let trimmed = trim_js(text);
                Ok((!trimmed.is_empty()).then_some(trimmed))
            }
            _ => Err(InvalidJob::StoredRecord),
        }
    };
    let mut result = Map::new();
    for key in [
        "search",
        "status",
        "provider",
        "language",
        "productLineId",
        "seriesId",
    ] {
        if let Some(value) = trim(key)? {
            result.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(set) = match trim("expansionId")? {
        Some(expansion) => Some(expansion),
        None => trim("setId")?,
    } {
        result.insert("setId".to_owned(), json!(set));
    }
    Ok(result)
}

fn observation(payload: &Value) -> Result<Map<String, Value>, InvalidJob> {
    let mut data = stored_fields(
        payload,
        &["action", "selectionMode", "observationIds", "reason"],
    )?;
    let reapply = payload["reapplyProfileMode"]
        .as_str()
        .filter(|mode| matches!(*mode, "current-active-profile" | "original-source-profile"));
    data.extend([
        (
            "scope".to_owned(),
            Value::Object(normalized_scope(&payload["scope"])?),
        ),
        (
            "profileSnapshot".to_owned(),
            payload["profileSnapshot"].clone(),
        ),
        ("reapplyProfileMode".to_owned(), json!(reapply)),
        (
            "promoteAsDraft".to_owned(),
            json!(payload["promoteAsDraft"] == Value::Bool(true)),
        ),
    ]);
    Ok(data)
}

fn candidate(
    kind: &str,
    payload: &Value,
    result: &Value,
) -> Result<Map<String, Value>, InvalidJob> {
    let mut data = stored_fields(payload, &["scopeRecordId", "reason"])?;
    if kind == "merge-candidate-promote-application-v1" {
        if payload["promotionApplicationVersion"].as_f64() != Some(1.0) {
            return Err(InvalidJob::ApplicationDiscriminator);
        }
        application_result::validate(result)?;
        data.insert("kind".to_owned(), json!("merge-candidate-promote"));
        data.insert("promotionApplicationVersion".to_owned(), json!(1));
    } else {
        if payload.get("promotionApplicationVersion").is_some() {
            return Err(InvalidJob::ApplicationDiscriminator);
        }
        data.insert("kind".to_owned(), json!(kind));
        data.insert("promotionApplicationVersion".to_owned(), Value::Null);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OWNER: Owner<'static> = Owner {
        tenant: "tenant",
        account: "account",
        user: "user",
    };

    #[test]
    fn a_failed_read_does_not_fall_through_to_the_other_family() {
        let job = read_status(" id ", OWNER, |stage, sql, parameters| {
            assert_eq!(stage, ReadStage::Observation);
            assert_eq!(sql, STATUS_SQL);
            assert_eq!(parameters, [" id "]);
            Err(InvalidJob::StoredRecord)
        });
        assert_eq!(job, Err(InvalidJob::StoredRecord));
    }

    #[test]
    fn an_observation_miss_does_not_authorize_the_second_rows_owner() {
        let mut stages = vec![];
        let result = read_status("fixture", OWNER, |stage, _, _| {
            stages.push(stage);
            Ok::<_, InvalidJob>((stage == ReadStage::MergeCandidate).then(|| json!({
                "job_kind": "merge-candidate-promote-application-v1",
                "payload": {},
                "event_context": {
                    "tenantId": "tenant",
                    "audit": { "forAccountId": "account", "performedByUserId": "not-the-owner" },
                },
            })))
        })
        .unwrap();
        assert_eq!(stages, [ReadStage::Observation, ReadStage::MergeCandidate]);
        assert_eq!(result, None);
    }
}
