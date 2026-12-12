//! Catalog's GET logic after host authentication. Sources are installed by the
//! host, not request-selected. This module neither registers a route nor opens a
//! connection; any source failure is returned to the host's normal error path.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{
    Value,
    value::{RawValue, to_raw_value},
};

use super::{OverviewError, ReadinessDocument, Snapshot, project};
use crate::activity::{
    Activity, Completeness, Job,
    audit_lifecycle::{AuditLifecycle, ProfileReview, ProfileTemplates},
};

pub mod job_source;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct JobScope {
    tenant: String,
    account: String,
    actor: String,
}

impl JobScope {
    pub fn from_admitted_context(tenant: String, account: String, actor: String) -> Self {
        Self {
            tenant,
            account,
            actor,
        }
    }

    pub fn bindings(&self) -> (&str, &str, &str) {
        (&self.tenant, &self.account, &self.actor)
    }
}

/// Owners come from the stored job context, not from query bindings. Missing
/// owners and non-matching rows are excluded before reading any job payload.
pub struct StoredJob {
    pub owner: Option<JobScope>,
    pub job: Box<RawValue>,
}

pub struct ActiveSnapshot {
    pub jobs: Vec<StoredJob>,
    pub completeness: Completeness,
}

pub struct Authenticated<'a> {
    pub permissions: &'a [&'a str],
    pub job_scope: Option<&'a JobScope>,
}

/// The host supplies the first decoded value of each query parameter.
#[derive(Default)]
pub struct Query<'a> {
    pub audience: Option<&'a str>,
    pub provider_send_window: Option<&'a str>,
}

pub struct CopyTemplates {
    pub job_summary: String,
    pub profile_audit: ProfileTemplates,
}

/// These are the existing owner reads. Optional values represent an
/// uninstalled capability, never an upstream read error.
pub trait Sources: Sync {
    type Error: Send;

    fn provider_send_window(
        &self,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, Self::Error>> + Send;
    fn readiness(&self) -> impl Future<Output = Result<Box<RawValue>, Self::Error>> + Send;
    fn profile_reviews(
        &self,
    ) -> impl Future<Output = Result<Vec<ProfileReview>, Self::Error>> + Send;
    fn recent_jobs(
        &self,
        scope: &JobScope,
    ) -> impl Future<Output = Result<Vec<StoredJob>, Self::Error>> + Send;
    fn active_snapshot(
        &self,
        scope: &JobScope,
    ) -> impl Future<Output = Result<Option<ActiveSnapshot>, Self::Error>> + Send;
    fn legacy_active_jobs(
        &self,
        scope: &JobScope,
    ) -> impl Future<Output = Result<Vec<StoredJob>, Self::Error>> + Send;
    fn count_spend(&self) -> impl Future<Output = Result<Option<Vec<Value>>, Self::Error>> + Send;
}

#[derive(Debug)]
pub enum ReadError<E> {
    Source(E),
    SourceDocument(serde_json::Error),
    Projection(OverviewError),
}

pub struct Reply {
    pub status: u16,
    pub json: String,
}

pub async fn get<S: Sources>(
    sources: &S,
    actor: Option<Authenticated<'_>>,
    query: Query<'_>,
    copy: CopyTemplates,
    now_iso: impl FnOnce() -> String,
) -> Result<Reply, ReadError<S::Error>> {
    let Some(actor) = actor else {
        return Ok(refusal(
            401,
            "authentication_required",
            "Authentication required.",
        ));
    };
    if !actor.permissions.contains(&"catalog.view") {
        return Ok(refusal(403, "authorization_forbidden", "Forbidden."));
    }
    let window = sources
        .provider_send_window()
        .await
        .map_err(ReadError::Source)?
        .unwrap_or_else(|| {
            RawValue::from_string(r#"{"state":"unavailable"}"#.to_owned())
                .expect("fixed window sentinel")
        });
    if query.provider_send_window == Some("true") {
        #[derive(Deserialize)]
        struct WindowState {
            state: String,
        }
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Window<'a> {
            provider_send_window: &'a RawValue,
        }
        let state =
            serde_json::from_str::<WindowState>(window.get()).map_err(ReadError::SourceDocument)?;
        let status = if state.state == "unavailable" {
            503
        } else {
            200
        };
        return json_reply(
            status,
            &Window {
                provider_send_window: &window,
            },
        );
    }

    let scope = actor.job_scope;
    let (readiness, profiles, recent, active) = futures_util::try_join!(
        sources.readiness(),
        sources.profile_reviews(),
        recent_jobs(sources, scope),
        active_jobs(sources, scope),
    )
    .map_err(ReadError::Source)?;
    let readiness = ReadinessDocument::from_owner(readiness).map_err(ReadError::SourceDocument)?;
    let recent = scoped_jobs(recent, scope).map_err(ReadError::SourceDocument)?;
    let active_jobs = scoped_jobs(active.jobs, scope).map_err(ReadError::SourceDocument)?;
    let spend = sources.count_spend().await.map_err(ReadError::Source)?;
    let snapshot = Snapshot {
        generated_at: now_iso(),
        readiness,
        count_spend: spend
            .as_ref()
            .map(to_raw_value)
            .transpose()
            .map_err(ReadError::SourceDocument)?,
        provider_send_window: window,
        activity: Activity::from_reads(
            query.audience == Some("daily"),
            recent,
            active_jobs,
            active.completeness,
            copy.job_summary,
        ),
        audit: AuditLifecycle::from_reads(profiles, copy.profile_audit),
    };
    let overview = project(&snapshot).map_err(ReadError::Projection)?;
    json_reply(200, &overview)
}

async fn recent_jobs<S: Sources>(
    sources: &S,
    scope: Option<&JobScope>,
) -> Result<Vec<StoredJob>, S::Error> {
    match scope {
        Some(scope) => sources.recent_jobs(scope).await,
        None => Ok(Vec::new()),
    }
}

async fn active_jobs<S: Sources>(
    sources: &S,
    scope: Option<&JobScope>,
) -> Result<ActiveSnapshot, S::Error> {
    let Some(scope) = scope else {
        return Ok(ActiveSnapshot {
            jobs: Vec::new(),
            completeness: Completeness::Complete,
        });
    };
    if let Some(snapshot) = sources.active_snapshot(scope).await? {
        Ok(snapshot)
    } else {
        Ok(ActiveSnapshot {
            jobs: sources.legacy_active_jobs(scope).await?,
            completeness: Completeness::Incomplete,
        })
    }
}

fn scoped_jobs(rows: Vec<StoredJob>, scope: Option<&JobScope>) -> serde_json::Result<Vec<Job>> {
    let Some(scope) = scope else {
        return Ok(Vec::new());
    };
    rows.into_iter()
        .filter(|row| row.owner.as_ref() == Some(scope))
        .map(|row| serde_json::from_str(row.job.get()))
        .collect()
}

fn refusal(status: u16, code: &str, message: &str) -> Reply {
    Reply {
        status,
        json: serde_json::json!({ "error": { "code": code, "message": message } }).to_string(),
    }
}

fn json_reply<E>(status: u16, body: &impl Serialize) -> Result<Reply, ReadError<E>> {
    Ok(Reply {
        status,
        json: serde_json::to_string(body).map_err(ReadError::SourceDocument)?,
    })
}

#[cfg(test)]
mod tests;
