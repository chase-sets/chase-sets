use std::{future::Future, sync::Arc};

use catalog_control_plane_readiness::readiness::ReadinessEvidence;
use corten::{
    App, Caller, Route, Routes,
    http::{Body, Response, StatusCode},
    prelude::get,
};

use super::{
    ControlPlaneOverviewAccess, WireAnswer, error_document, failure, overview::ControlPlane,
};

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-control-plane/readiness")]
struct Readiness;

#[derive(Debug)]
pub struct ReadinessUnavailable;

/// The installed Catalog owner supplies redacted evidence, not an assembled
/// response or a provider selected by the request. No evidence is requested
/// until the host-resolved actor passes the same catalog.view gate as overview.
pub trait ReadinessHost: Send + Sync + 'static {
    fn evidence(
        &self,
    ) -> impl Future<Output = Result<ReadinessEvidence, ReadinessUnavailable>> + Send;
}

pub fn control_plane_readiness_app(host: impl ReadinessHost) -> App {
    let host = Arc::new(host);
    App::new(Routes::new()).api::<ControlPlane>(|api| {
        api.route::<Readiness>(get(move |_: Caller<ControlPlaneOverviewAccess>| {
            answer(Arc::clone(&host))
        }))
        .errors(error_document)
    })
}

async fn answer(host: Arc<impl ReadinessHost>) -> WireAnswer {
    let Ok(evidence) = host.evidence().await else {
        return WireAnswer(failure(StatusCode::INTERNAL_SERVER_ERROR));
    };
    WireAnswer(match serde_json::to_string(&evidence.project()) {
        Ok(body) => Response::builder()
            .header("content-type", "application/json")
            .body(Body::from(body))
            .expect("fixed JSON response"),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR),
    })
}
