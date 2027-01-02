//! Catalog's admin sync-run response from a stored parent and linked rows.
//! The caller supplies the admitted actor and read snapshot, never browser hints.
use std::{collections::BTreeMap, future::Future};

use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    ChildStatus, DurableStatus, IntegrationJob, LinkState, NOT_ASKED, Phase, RunStatus,
    child_status, linked_run::RunOwner, run_status, trimmed,
};

#[derive(Debug, Eq, PartialEq)]
pub struct InvalidSnapshot;

pub const PUBLIC_RUN_SQL: &str = include_str!("public-run.sql");

pub struct PublicRunQuery<'a>([&'a str; 4]);

impl<'a> PublicRunQuery<'a> {
    pub fn bindings(&self) -> [&'a str; 4] {
        self.0
    }
}

pub trait PublicRunRead {
    type Error;

    /// Execute only PUBLIC_RUN_SQL on the admitted Catalog connection.
    fn public_run(
        &mut self,
        query: PublicRunQuery<'_>,
    ) -> impl Future<Output = Result<Option<PublicRunRow>, Self::Error>> + Send;
}

#[derive(Deserialize)]
pub struct PublicRunRow {
    parent: Value,
    children: BTreeMap<String, ChildSnapshot>,
}

#[derive(Debug, Eq, PartialEq)]
pub enum PublicRunError<E> {
    InvalidRequest,
    Storage(E),
    InvalidSnapshot,
}

/// Read the public run using the same statement snapshot for its parent and children.
pub async fn read_public_run<T: PublicRunRead>(
    store: &mut T,
    run_id: &str,
    owner: RunOwner<'_>,
) -> Result<Option<Value>, PublicRunError<T::Error>> {
    let [tenant, account, user] = owner.keys();
    let bindings = [run_id, tenant, account, user];
    if bindings.iter().any(|value| value.is_empty()) {
        return Err(PublicRunError::InvalidRequest);
    }
    let Some(mut row) = store
        .public_run(PublicRunQuery(bindings))
        .await
        .map_err(PublicRunError::Storage)?
    else {
        return Ok(None);
    };
    if row.parent.get("jobId").and_then(Value::as_str) != Some(run_id)
        || row.parent.get("jobKind").and_then(Value::as_str) != Some("catalog-sync-scope")
        || !owned(&row.parent, &owner)
    {
        return Err(PublicRunError::InvalidSnapshot);
    }
    // DurableJobStore accepts historical JSON strings as well as stored objects.
    for key in ["payload", "result"] {
        decode_json_field(&mut row.parent, key).map_err(|_| PublicRunError::InvalidSnapshot)?;
    }
    for snapshot in row
        .children
        .values_mut()
        .filter(|child| owned(&child.record, &owner))
    {
        for key in ["payload", "progress", "result"] {
            decode_json_field(&mut snapshot.record, key)
                .map_err(|_| PublicRunError::InvalidSnapshot)?;
        }
    }
    project_public_run(run_id, owner, Some(&row.parent), &row.children)
        .map_err(|_| PublicRunError::InvalidSnapshot)?
        .map(Some)
        .ok_or(PublicRunError::InvalidSnapshot)
}

fn decode_json_field(record: &mut Value, key: &str) -> Result<(), InvalidSnapshot> {
    if let Some(field) = record.get_mut(key) {
        if let Some(encoded) = field.as_str() {
            *field = serde_json::from_str(encoded).map_err(|_| InvalidSnapshot)?;
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct ChildSnapshot {
    pub record: Value,
    /// Missing or past expiry at the read clock, as in the linked-run query.
    pub lease_expired: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventContext<'a> {
    tenant_id: &'a str,
    #[serde(borrow)]
    audit: Audit<'a>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Audit<'a> {
    for_account_id: &'a str,
    performed_by_user_id: &'a str,
}

fn owned(record: &Value, owner: &RunOwner<'_>) -> bool {
    record
        .get("eventContext")
        .and_then(|context| EventContext::deserialize(context).ok())
        .is_some_and(|context| {
            owner.matches(
                context.tenant_id,
                context.audit.for_account_id,
                context.audit.performed_by_user_id,
            )
        })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Parent {
    status: String,
    payload: ParentPayload,
    result: Option<Fanout>,
    error_message: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ParentPayload {
    scope: Value,
    selected_units: Vec<Value>,
    preview: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fanout {
    child_jobs: Option<Vec<Link>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Link {
    provider_key: String,
    unit_key: String,
    profile_key: String,
    profile_version: String,
    display_name: String,
    child_execution_scope: Value,
    child_job_id: Option<String>,
    sync_run_link_state: String,
    error_message: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Child {
    status: String,
    payload: ChildPayload,
    progress: Progress,
    result: Option<Value>,
    error_message: Option<String>,
    created_at: String,
    started_at: Option<String>,
    completed_at: Option<String>,
    updated_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChildPayload {
    action: String,
    sync_run_id: Option<String>,
    scope: BTreeMap<String, Value>,
    profile_snapshot: Option<Value>,
    reapply_profile_mode: Option<String>,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct Progress {
    phase: String,
    completed: u64,
    total: u64,
    current_name: Option<String>,
    status: Option<String>,
}

/// Returns not-found for absent and non-owned parents alike. A foreign child
/// must not contribute a snapshot, status, targets or diagnostics.
pub fn project_public_run(
    run_id: &str,
    owner: RunOwner<'_>,
    record: Option<&Value>,
    child_snapshots: &BTreeMap<String, ChildSnapshot>,
) -> Result<Option<Value>, InvalidSnapshot> {
    let Some(record) = record.filter(|record| {
        record.get("jobKind").and_then(Value::as_str) == Some("catalog-sync-scope")
            && owned(record, &owner)
    }) else {
        return Ok(None);
    };
    if run_id.is_empty() || record.get("jobId").and_then(Value::as_str) != Some(run_id) {
        return Err(InvalidSnapshot);
    }
    let parent = Parent::deserialize(record).map_err(|_| InvalidSnapshot)?;
    let mut progress = RunProgress::default();
    let mut statuses = Vec::new();
    let mut children = Vec::new();
    let selected = parent.payload.selected_units.len();
    for mut link in parent
        .result
        .and_then(|result| result.child_jobs)
        .unwrap_or_default()
    {
        let linked = match link.sync_run_link_state.as_str() {
            "attached-to-child-payload" => LinkState::Attached,
            "reused-active-child-job" => LinkState::ReusedActive,
            "reused-settled-child-job" => LinkState::ReusedSettled,
            "child-enqueue-failed" => LinkState::EnqueueFailed,
            _ => return Err(InvalidSnapshot),
        };
        let child = link
            .child_job_id
            .as_deref()
            .and_then(|id| child_snapshots.get(id).map(|snapshot| (id, snapshot)))
            .filter(|(_, snapshot)| owned(&snapshot.record, &owner));
        let (status, targets, public_job) = match child {
            Some((id, child)) => {
                let (status, targets, wire) = project_child(id, child, linked)?;
                let asked = wire["scope"]["ingestionUnitKey"].as_str();
                if asked.is_none_or(|unit| unit == link.unit_key) {
                    (status, Some(targets), wire)
                } else {
                    // A run of an earlier release may name one job for two units.
                    link.error_message = Some(NOT_ASKED.to_owned());
                    (ChildStatus::Failed, None, Value::Null)
                }
            }
            None => (child_status(linked, None), None, Value::Null),
        };
        progress.record(status, targets)?;
        statuses.push(status);
        children.push(json!({
            "providerKey": link.provider_key, "unitKey": link.unit_key, "profileKey": link.profile_key,
            "profileVersion": link.profile_version, "displayName": link.display_name,
            "childExecutionScope": link.child_execution_scope, "childJobId": link.child_job_id,
            "syncRunLinkState": link.sync_run_link_state, "errorMessage": link.error_message,
            "status": child_wire(status), "job": public_job,
        }));
    }
    let status = match run_status(&statuses, selected, durable(&parent.status)?) {
        RunStatus::Queued => "queued",
        RunStatus::Running => "running",
        RunStatus::Completed => "completed",
        RunStatus::Partial => "partial",
        RunStatus::Failed => "failed",
        RunStatus::Cancelled => "cancelled",
    };
    Ok(Some(json!({
        "syncRunId": run_id, "scope": parent.payload.scope, "status": status,
        "progress": progress.wire(selected), "selectedUnits": parent.payload.selected_units,
        "childJobs": children,
        "consistency": {
            "duplicateSubmissionPolicy": "reuse-active-sync-run",
            "childScopePolicy": "deterministic-from-provider-participation-preview",
            "profileSnapshotPolicy": "selected-active-provider-units-snapshotted-at-enqueue",
            "childRetryResumeCancelPolicy": "delegated-to-provider-import-jobs",
            "partialFailurePolicy": "visible-per-provider-child-job",
        },
        "preview": parent.payload.preview, "errorMessage": parent.error_message,
        "createdAt": parent.created_at, "updatedAt": parent.updated_at,
    })))
}

/// An import by itself, as whoever asked for it is told of it. None for anyone else.
pub fn project_public_job(
    mut snapshot: ChildSnapshot,
    owner: &RunOwner<'_>,
) -> Result<Option<Value>, InvalidSnapshot> {
    decode_json_field(&mut snapshot.record, "eventContext")?;
    if !owned(&snapshot.record, owner) {
        return Ok(None);
    }
    for key in ["payload", "progress", "result"] {
        decode_json_field(&mut snapshot.record, key)?;
    }
    let id = snapshot.record.get("jobId").and_then(Value::as_str);
    let id = id.ok_or(InvalidSnapshot)?.to_owned();
    let (_, _, told) = project_child(&id, &snapshot, LinkState::Attached)?;
    Ok(Some(told))
}

fn project_child(
    id: &str,
    snapshot: &ChildSnapshot,
    link: LinkState,
) -> Result<(ChildStatus, (u64, u64), Value), InvalidSnapshot> {
    if snapshot.record.get("jobId").and_then(Value::as_str) != Some(id) {
        return Err(InvalidSnapshot);
    }
    let job = Child::deserialize(&snapshot.record).map_err(|_| InvalidSnapshot)?;
    let extension = job.payload.scope.get("execution");
    let phase = match job.progress.phase.as_str() {
        "queued" => Phase::Queued,
        "processing" => Phase::Processing,
        "waiting-for-extension" => Phase::WaitingForExtension,
        "completed" => Phase::Completed,
        "failed" => Phase::Failed,
        _ => return Err(InvalidSnapshot),
    };
    let durable_status = durable(&job.status)?;
    let facts = || IntegrationJob {
        status: durable_status,
        phase,
        extension_scope: extension
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty()),
        lease_expired: snapshot.lease_expired,
        failed_outcomes: job
            .result
            .as_ref()
            .and_then(|value| value.get("failed"))
            .and_then(Value::as_u64)
            .unwrap_or(0),
        error_message: job.error_message.as_deref(),
    };
    let status = child_status(link, Some(facts()));
    let operator = child_status(LinkState::Attached, Some(facts()));
    let mode = job.payload.reapply_profile_mode.filter(|mode| {
        matches!(
            mode.as_str(),
            "current-active-profile" | "original-source-profile"
        )
    });
    let work = if job.payload.action == "reapply" {
        "leased-work-units"
    } else {
        "leased-job-turns"
    };
    let scope = normalized_scope(&job.payload.scope)?;
    let wire = json!({
        "jobId": id, "syncRunId": job.payload.sync_run_id, "action": job.payload.action,
        "scope": scope, "profileSnapshot": job.payload.profile_snapshot, "reapplyProfileMode": mode,
        "status": job.status, "operatorStatus": child_wire(operator),
        "consistency": {
            "duplicateSubmissionPolicy": "reuse-active-job", "profileSnapshotPolicy": "snapshotted-at-enqueue",
            "retryResumePolicy": "skip-completed-outcomes", "partialFailurePolicy": "mixed-outcomes",
            "workUnitClaimPolicy": work,
        },
        "progress": job.progress, "result": job.result, "errorMessage": job.error_message,
        "createdAt": job.created_at, "startedAt": job.started_at, "completedAt": job.completed_at,
        "updatedAt": job.updated_at,
    });
    Ok((status, (job.progress.completed, job.progress.total), wire))
}

fn normalized_scope(
    scope: &BTreeMap<String, Value>,
) -> Result<BTreeMap<&str, Value>, InvalidSnapshot> {
    let mut fields = BTreeMap::new();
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
        if let Some(raw) = scope.get(key).filter(|raw| !raw.is_null()) {
            let raw = raw.as_str().ok_or(InvalidSnapshot)?;
            let text = if key == "setName"
                && scope.get("execution").and_then(Value::as_str)
                    == Some("extension-sealed-products")
            {
                raw
            } else {
                trimmed(raw)
            };
            if !text.is_empty() {
                fields.insert(key, Value::from(text));
            }
        }
    }
    if let Some(execution) = scope.get("execution") {
        fields.insert("execution", execution.clone());
    }
    Ok(fields)
}

fn durable(status: &str) -> Result<DurableStatus, InvalidSnapshot> {
    match status {
        "queued" => Ok(DurableStatus::Queued),
        "running" => Ok(DurableStatus::Running),
        "completed" => Ok(DurableStatus::Completed),
        "failed" => Ok(DurableStatus::Failed),
        _ => Err(InvalidSnapshot),
    }
}

fn child_wire(status: ChildStatus) -> &'static str {
    match status {
        ChildStatus::Queued => "queued",
        ChildStatus::Running => "running",
        ChildStatus::Stale => "stale",
        ChildStatus::Retried => "retried",
        ChildStatus::ReusedActive => "reused-active-job",
        ChildStatus::Completed => "completed",
        ChildStatus::Partial => "partial",
        ChildStatus::Failed => "failed",
        ChildStatus::Cancelled => "cancelled",
    }
}

#[derive(Default)]
struct RunProgress {
    counts: BTreeMap<&'static str, usize>,
    completed: u64,
    total: u64,
}

impl RunProgress {
    fn record(
        &mut self,
        status: ChildStatus,
        targets: Option<(u64, u64)>,
    ) -> Result<(), InvalidSnapshot> {
        match status {
            ChildStatus::ReusedActive => *self.counts.entry("queued").or_default() += 1,
            ChildStatus::Retried => {}
            _ => *self.counts.entry(child_wire(status)).or_default() += 1,
        }
        let (completed, total) = targets.unwrap_or_else(|| {
            (
                u64::from(matches!(
                    status,
                    ChildStatus::Completed
                        | ChildStatus::Partial
                        | ChildStatus::Failed
                        | ChildStatus::Cancelled
                )),
                1,
            )
        });
        self.completed = self
            .completed
            .checked_add(completed)
            .ok_or(InvalidSnapshot)?;
        self.total = self.total.checked_add(total).ok_or(InvalidSnapshot)?;
        Ok(())
    }

    fn wire(self, selected: usize) -> Value {
        let count = |key| self.counts.get(key).copied().unwrap_or(0);
        json!({
            "childJobs": {
                "total": selected, "queued": count("queued"), "running": count("running"),
                "completed": count("completed"), "partial": count("partial"), "failed": count("failed"),
                "cancelled": count("cancelled"), "stale": count("stale"),
            },
            "providerTargets": { "completed": self.completed, "total": if self.total == 0 { selected as u64 } else { self.total } }
        })
    }
}
