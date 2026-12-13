use std::{future::Future, sync::Arc};

use catalog_control_plane_readiness::{
    activity::Completeness,
    overview::read::{ActiveSnapshot, JobScope},
};
use corten::{
    App, Caller, Route, Routes,
    http::{Body, Response, StatusCode, Uri},
    prelude::get,
};
use serde::Serialize;
use serde_json::value::RawValue;

use super::{
    IntegrationJobAccess, IntegrationJobs, WireAnswer, decode_segment, error_document, failure,
};

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-jobs/active")]
struct Active;

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-jobs/{job_id}")]
struct Detail {
    job_id: String,
}

#[derive(Debug)]
pub struct SnapshotUnavailable;

/// An installed Catalog owner read, not a request-selected connection, kind
/// roster, or generic SQL capability.
pub trait IntegrationSnapshotHost: Send + Sync + 'static {
    fn active(
        &self,
        scope: &JobScope,
    ) -> impl Future<Output = Result<ActiveSnapshot, SnapshotUnavailable>> + Send;

    fn detail(
        &self,
        scope: &JobScope,
        job_id: &str,
    ) -> impl Future<Output = Result<Option<Box<RawValue>>, SnapshotUnavailable>> + Send;
}

pub fn integration_job_snapshots_app(host: impl IntegrationSnapshotHost) -> App {
    let active_host = Arc::new(host);
    let detail_host = Arc::clone(&active_host);
    App::new(Routes::new()).api::<IntegrationJobs>(|api| {
        api.route::<Active>(get(move |Caller(actor): Caller<IntegrationJobAccess>| {
            active(Arc::clone(&active_host), actor)
        }))
        .route::<Detail>(get(
            move |Caller(actor): Caller<IntegrationJobAccess>, uri: Uri| {
                detail(Arc::clone(&detail_host), actor, uri)
            },
        ))
        .errors(error_document)
    })
}

#[derive(Serialize)]
struct ActiveDocument {
    items: Vec<Box<RawValue>>,
    total: usize,
    count: usize,
    completeness: Completeness,
}

async fn active(
    host: Arc<impl IntegrationSnapshotHost>,
    actor: IntegrationJobAccess,
) -> WireAnswer {
    let scope = JobScope::from_admitted_context(actor.tenant, actor.account, actor.user);
    let Ok(snapshot) = host.active(&scope).await else {
        return WireAnswer(failure(StatusCode::INTERNAL_SERVER_ERROR));
    };
    let count = snapshot.jobs.len();
    let document = ActiveDocument {
        items: snapshot.jobs.into_iter().map(|stored| stored.job).collect(),
        total: count,
        count,
        completeness: snapshot.completeness,
    };
    WireAnswer(match serde_json::to_string(&document) {
        Ok(body) => json_response(body),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR),
    })
}

async fn detail(
    host: Arc<impl IntegrationSnapshotHost>,
    actor: IntegrationJobAccess,
    uri: Uri,
) -> WireAnswer {
    let Some(raw_job_id) = uri
        .path()
        .strip_prefix("/api/catalog/source-observations/integration-jobs/")
        .filter(|id| !id.is_empty() && !id.contains('/'))
    else {
        return WireAnswer(failure(StatusCode::NOT_FOUND));
    };
    let job_id = decode_segment(raw_job_id);
    let scope = JobScope::from_admitted_context(actor.tenant, actor.account, actor.user);
    WireAnswer(match host.detail(&scope, &job_id).await {
        Ok(Some(job)) => json_response(job.get().to_owned()),
        Ok(None) => failure(StatusCode::NOT_FOUND),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR),
    })
}

fn json_response(body: String) -> Response {
    Response::builder()
        .header("content-type", "application/json")
        .body(Body::from(body))
        .expect("fixed JSON response")
}
