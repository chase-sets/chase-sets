//! Discovery's Google Shopping job status read and its unmounted endpoint.
//! The host resolves the actor and request context, owns path decoding, and
//! supplies the read capability.

use std::future::Future;

use chase_sets_platform_runtime::{DurableJobPublicFields, DurableJobStatus};
use serde::Deserialize;
use serde_json::Value;

mod endpoint;
pub use endpoint::{StatusEndpointError, StatusRefusal, get_job_status};

pub struct StatusQuery<'a> {
    job_id: &'a str,
}

impl<'a> StatusQuery<'a> {
    pub fn sql_and_params(&self) -> (&'static str, [&'a str; 1]) {
        (include_str!("status.sql"), [self.job_id])
    }
}

/// A projection containing only the columns the public response needs.
/// The reader formats timestamptz in the incumbent UTC millisecond wire form.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StatusRow {
    pub job_id: String,
    pub job_kind: String,
    pub status: String,
    pub progress: Value,
    pub result: Option<Value>,
    pub error_message: Option<String>,
    pub created_at: String,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub updated_at: String,
}

pub trait StatusReader: Sync {
    type Error;

    fn read(
        &self,
        query: StatusQuery<'_>,
    ) -> impl Future<Output = Result<Option<StatusRow>, Self::Error>> + Send;
}

#[derive(Debug, Eq, PartialEq)]
pub enum StatusReadError<E> {
    Read(E),
    UnexpectedJob,
    UnknownStatus,
}

pub async fn read_status<R: StatusReader>(
    reader: &R,
    job_id: &str,
) -> Result<Option<Value>, StatusReadError<R::Error>> {
    let Some(row) = reader
        .read(StatusQuery { job_id })
        .await
        .map_err(StatusReadError::Read)?
    else {
        return Ok(None);
    };
    if row.job_id != job_id {
        return Err(StatusReadError::UnexpectedJob);
    }
    let status = match row.status.as_str() {
        "queued" => DurableJobStatus::Queued,
        "running" => DurableJobStatus::Running,
        "completed" => DurableJobStatus::Completed,
        "failed" => DurableJobStatus::Failed,
        _ => return Err(StatusReadError::UnknownStatus),
    };
    let fields = DurableJobPublicFields {
        job_id: &row.job_id,
        job_kind: &row.job_kind,
        status,
        progress: &row.progress,
        result: row.result.as_ref(),
        error_message: row.error_message.as_deref(),
        created_at: &row.created_at,
        started_at: row.started_at.as_deref(),
        completed_at: row.completed_at.as_deref(),
        updated_at: &row.updated_at,
    };
    Ok(Some(fields.to_json()))
}
