//! Scoped Catalog integration-job reads using the shared durable SQL protocol.
//! The caller installs a Catalog-owned SELECT capability; no connection or
//! write authority is opened here.

use chase_sets_platform_runtime::{
    DurableJobPostgresReader, DurableJobReadConnection, DurableJobReadScope, DurableJobScopedRead,
};
use serde::{Deserialize, Serialize, de::Error};
use serde_json::{
    Map, Value, from_str,
    value::{RawValue, to_raw_value},
};

use super::{ActiveSnapshot, JobScope, StoredJob};
use crate::{activity::Completeness, job_failure_reason::js_space, timestamp_ms};

pub mod replay;

const TABLE: &str = "catalog_source_observation_integration_durable_jobs";
const DEFAULT_KINDS: &[&str] = &["import", "reapply"];
const EXTENDED_KINDS: &[&str] = &[
    "import",
    "reapply",
    "extension-set-names",
    "extension-sealed-products",
];
const ACTIVE_LIMIT: i32 = 50;
const CANCELLED: &str = "Operator cancelled provider import job.";

#[derive(Clone, Copy)]
pub struct IntegrationJobReads {
    kinds: &'static [&'static str],
}

impl IntegrationJobReads {
    /// Selected from installed Catalog set-name/sealed request services,
    /// never from a browser query or job payload.
    pub fn from_installed_extensions(extension_jobs: bool) -> Self {
        Self {
            kinds: if extension_jobs {
                EXTENDED_KINDS
            } else {
                DEFAULT_KINDS
            },
        }
    }

    pub async fn detail<C: DurableJobReadConnection<Row = Row>>(
        &self,
        connection: C,
        job_id: &str,
        scope: &JobScope,
        now_ms: impl FnMut() -> i128,
    ) -> Result<Option<Box<RawValue>>, ReadFailure<C::Error>> {
        let mut reader =
            DurableJobPostgresReader::new(connection, TABLE).expect("fixed Catalog table");
        let row = reader.get(job_id).await.map_err(ReadFailure::Database)?;
        self.detail_from_row(row, job_id, scope, now_ms)
            .map_err(ReadFailure::Row)
    }

    fn detail_from_row(
        &self,
        row: Option<Row>,
        job_id: &str,
        scope: &JobScope,
        mut now_ms: impl FnMut() -> i128,
    ) -> serde_json::Result<Option<Box<RawValue>>> {
        let Some(row) =
            row.filter(|row| row.job_id == job_id && self.visible_owner(row, scope).is_some())
        else {
            return Ok(None);
        };
        row.view(&mut now_ms).map(Some)
    }

    pub async fn recent<C: DurableJobReadConnection<Row = Row>>(
        &self,
        connection: C,
        scope: &JobScope,
        now_ms: impl FnMut() -> i128,
    ) -> Result<Vec<StoredJob>, ReadFailure<C::Error>> {
        let mut reader =
            DurableJobPostgresReader::new(connection, TABLE).expect("fixed Catalog table");
        let rows = reader
            .list_recent(self.request(scope, None))
            .await
            .map_err(ReadFailure::Database)?;
        self.project(rows, scope, now_ms).map_err(ReadFailure::Row)
    }

    pub async fn active<C: DurableJobReadConnection<Row = Row>>(
        &self,
        connection: C,
        scope: &JobScope,
        now_ms: impl FnMut() -> i128,
    ) -> Result<ActiveSnapshot, ReadFailure<C::Error>> {
        let mut reader =
            DurableJobPostgresReader::new(connection, TABLE).expect("fixed Catalog table");
        let snapshot = reader
            .list_active_snapshot(self.request(scope, Some(ACTIVE_LIMIT)))
            .await
            .map_err(ReadFailure::Database)?;
        Ok(ActiveSnapshot {
            jobs: self
                .project(snapshot.items, scope, now_ms)
                .map_err(ReadFailure::Row)?,
            // The shared reader truncates before Catalog's exact context
            // recheck, including when a foreign row consumed a position.
            completeness: if snapshot.complete {
                Completeness::Complete
            } else {
                Completeness::Incomplete
            },
        })
    }

    fn request<'a>(&self, scope: &'a JobScope, limit: Option<i32>) -> DurableJobScopedRead<'a> {
        let (tenant, account, actor) = scope.bindings();
        DurableJobScopedRead {
            job_kinds: self.kinds,
            scope: DurableJobReadScope {
                tenant_id: Some(tenant),
                for_account_id: Some(account),
                performed_by_user_id: Some(actor),
            },
            limit,
        }
    }

    fn project(
        &self,
        rows: Vec<Row>,
        scope: &JobScope,
        mut now_ms: impl FnMut() -> i128,
    ) -> serde_json::Result<Vec<StoredJob>> {
        rows.into_iter()
            .filter_map(|row| {
                let owner = self.visible_owner(&row, scope)?;
                Some(row.view(&mut now_ms).map(|job| StoredJob {
                    owner: Some(owner),
                    job,
                }))
            })
            .collect()
    }

    fn visible_owner(&self, row: &Row, scope: &JobScope) -> Option<JobScope> {
        if !self.kinds.contains(&row.job_kind.as_str()) {
            return None;
        }
        row.owner().filter(|owner| owner == scope)
    }
}

#[derive(Debug)]
pub enum ReadFailure<E> {
    Database(E),
    Row(serde_json::Error),
}

/// JSON columns retain their raw JSONB representation until after the exact
/// owner check. The connector supplies the same millisecond UTC timestamps
/// as the incumbent durable-job reader.
#[derive(Deserialize)]
pub struct Row {
    job_id: String,
    job_kind: String,
    status: String,
    payload: Box<RawValue>,
    progress: Box<RawValue>,
    result: Option<Box<RawValue>>,
    error_message: Option<String>,
    event_context: Option<Box<RawValue>>,
    claimed_until: Option<String>,
    created_at: String,
    started_at: Option<String>,
    completed_at: Option<String>,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    tenant_id: String,
    audit: AuditOwner,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuditOwner {
    for_account_id: String,
    performed_by_user_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    action: String,
    sync_run_id: Option<String>,
    scope: Map<String, Value>,
    profile_snapshot: Option<Box<RawValue>>,
    reapply_profile_mode: Option<String>,
}

#[derive(Deserialize)]
struct Progress {
    phase: String,
}

#[derive(Deserialize)]
struct ResultEvidence {
    failed: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct View<'a> {
    job_id: &'a str,
    sync_run_id: Option<&'a str>,
    action: &'a str,
    scope: Map<String, Value>,
    profile_snapshot: Option<&'a RawValue>,
    reapply_profile_mode: Option<&'a str>,
    status: &'a str,
    operator_status: &'a str,
    consistency: Consistency,
    progress: &'a RawValue,
    result: Option<&'a RawValue>,
    error_message: Option<&'a str>,
    created_at: &'a str,
    started_at: Option<&'a str>,
    completed_at: Option<&'a str>,
    updated_at: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Consistency {
    duplicate_submission_policy: &'static str,
    profile_snapshot_policy: &'static str,
    retry_resume_policy: &'static str,
    partial_failure_policy: &'static str,
    work_unit_claim_policy: &'static str,
}

fn decoded(raw: &RawValue) -> serde_json::Result<Option<Box<RawValue>>> {
    if raw.get().starts_with('"') {
        Ok(Some(RawValue::from_string(from_str(raw.get())?)?))
    } else {
        Ok(None)
    }
}

impl Row {
    fn owner(&self) -> Option<JobScope> {
        let raw = self.event_context.as_deref()?;
        let decoded = decoded(raw).ok()?;
        let owner: Owner = from_str(decoded.as_deref().unwrap_or(raw).get()).ok()?;
        Some(JobScope::from_admitted_context(
            owner.tenant_id,
            owner.audit.for_account_id,
            owner.audit.performed_by_user_id,
        ))
    }

    fn view(&self, now_ms: &mut impl FnMut() -> i128) -> serde_json::Result<Box<RawValue>> {
        let payload = decoded(&self.payload)?;
        let payload: Payload = from_str(payload.as_deref().unwrap_or(&self.payload).get())?;
        let progress = decoded(&self.progress)?;
        let progress = progress.as_deref().unwrap_or(&self.progress);
        let phase: Progress = from_str(progress.get())?;
        let result_decoded = self.result.as_deref().map(decoded).transpose()?.flatten();
        let result = result_decoded
            .as_deref()
            .or(self.result.as_deref())
            .filter(|raw| raw.get() != "null");
        let extension_execution = payload
            .scope
            .get("execution")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty());
        let operator_status =
            self.operator_status(&phase.phase, extension_execution, result, now_ms)?;
        let scope = normalize_scope(payload.scope)?;
        let mode = payload
            .reapply_profile_mode
            .as_deref()
            .filter(|value| matches!(*value, "current-active-profile" | "original-source-profile"));
        to_raw_value(&View {
            job_id: &self.job_id,
            sync_run_id: payload.sync_run_id.as_deref(),
            action: &payload.action,
            scope,
            profile_snapshot: payload.profile_snapshot.as_deref(),
            reapply_profile_mode: mode,
            status: &self.status,
            operator_status,
            consistency: Consistency {
                duplicate_submission_policy: "reuse-active-job",
                profile_snapshot_policy: "snapshotted-at-enqueue",
                retry_resume_policy: "skip-completed-outcomes",
                partial_failure_policy: "mixed-outcomes",
                work_unit_claim_policy: if payload.action == "reapply" {
                    "leased-work-units"
                } else {
                    "leased-job-turns"
                },
            },
            progress,
            result,
            error_message: self.error_message.as_deref(),
            created_at: &self.created_at,
            started_at: self.started_at.as_deref(),
            completed_at: self.completed_at.as_deref(),
            updated_at: &self.updated_at,
        })
    }

    fn operator_status(
        &self,
        phase: &str,
        extension_execution: bool,
        result: Option<&RawValue>,
        now_ms: &mut impl FnMut() -> i128,
    ) -> serde_json::Result<&'static str> {
        let completed = || -> serde_json::Result<&'static str> {
            let failed = result
                .map(|raw| from_str::<ResultEvidence>(raw.get()))
                .transpose()?
                .and_then(|result| result.failed)
                .unwrap_or(0.0);
            Ok(if failed > 0.0 { "partial" } else { "completed" })
        };
        match self.status.as_str() {
            "failed" if self.error_message.as_deref() == Some(CANCELLED) => Ok("cancelled"),
            "completed" => completed(),
            "failed" => Ok("failed"),
            status @ ("running" | "queued") => match phase {
                "completed" => completed(),
                "failed" => Ok("failed"),
                "waiting-for-extension" if status == "running" && extension_execution => {
                    Ok("running")
                }
                _ if status == "running" || phase != "queued" => {
                    let expires = self.claimed_until.as_deref().and_then(timestamp_ms);
                    Ok(if expires.is_none_or(|expires| expires <= now_ms()) {
                        "stale"
                    } else {
                        "running"
                    })
                }
                _ => Ok("queued"),
            },
            _ => Err(serde_json::Error::custom(
                "invalid Catalog durable job status",
            )),
        }
    }
}

fn normalize_scope(source: Map<String, Value>) -> serde_json::Result<Map<String, Value>> {
    let mut normalized = Map::new();
    let preserve_set_name =
        source.get("execution").and_then(Value::as_str) == Some("extension-sealed-products");
    for key in [
        "provider",
        "profileKey",
        "ingestionUnitKey",
        "language",
        "seriesId",
        "setId",
        "productLineId",
        "setName",
        "productId",
        "planningFingerprint",
    ] {
        let value = match source.get(key) {
            None | Some(Value::Null) => continue,
            Some(Value::String(text)) => text,
            _ => {
                return Err(serde_json::Error::custom(
                    "invalid Catalog durable job scope",
                ));
            }
        };
        let value = if key == "setName" && preserve_set_name {
            value.as_str()
        } else {
            value.trim_matches(js_space)
        };
        if !value.is_empty() {
            normalized.insert(key.to_owned(), Value::String(value.to_owned()));
        }
    }
    if let Some(execution) = source.get("execution") {
        normalized.insert("execution".to_owned(), execution.clone());
    }
    Ok(normalized)
}

#[cfg(test)]
mod tests;
