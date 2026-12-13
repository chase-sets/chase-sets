use std::sync::Arc;

use catalog_control_plane_readiness::overview::read::{
    self, Authenticated, CopyTemplates, JobScope, Query, Sources,
};
use corten::{
    App, Caller, Identify, Local, Refused, Route, Routes,
    http::{Body, Response, StatusCode, Uri, request::Parts},
    prelude::get,
};

use super::{WireAnswer, error_document, failure};

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-control-plane")]
pub(super) struct ControlPlane;

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-control-plane/overview")]
struct Overview;

#[derive(Clone, Hash)]
pub struct ControlPlaneOverviewAccess {
    can_view: bool,
    job_scope: Option<JobScope>,
}

impl ControlPlaneOverviewAccess {
    /// From the resolved actor and effective event context, never from request
    /// headers or query values. Actor admission is independent of job scope.
    pub fn from_resolved_actor(
        permissions: &[impl AsRef<str>],
        job_scope: Option<JobScope>,
    ) -> Self {
        Self {
            can_view: permissions.iter().any(|p| p.as_ref() == "catalog.view"),
            job_scope: job_scope.filter(|scope| {
                let (tenant, account, actor) = scope.bindings();
                !tenant.is_empty() && !account.is_empty() && !actor.is_empty()
            }),
        }
    }
}

impl<S: Sync> Identify<S> for ControlPlaneOverviewAccess {
    async fn identify(parts: &Parts, _: &S) -> Result<Self, Refused> {
        match parts.extensions.get::<Self>() {
            Some(actor) if actor.can_view => Ok(actor.clone()),
            Some(_) => Err(Refused::forbidden()),
            None => Err(Refused::sign_in(
                &Local::parse("/access/sign-in").expect("fixed local address"),
            )),
        }
    }
}

/// Detached Catalog route. The host supplies installed sources, localized copy
/// and the clock. This constructor does not choose any live reader or provider.
pub fn control_plane_overview_app(
    host: impl Sources + Send + 'static,
    copy: impl Fn() -> CopyTemplates + Send + Sync + 'static,
    now_iso: impl Fn() -> String + Send + Sync + 'static,
) -> App {
    let host = Arc::new(host);
    let copy = Arc::new(copy);
    let clock = Arc::new(now_iso);
    App::new(Routes::new()).api::<ControlPlane>(|api| {
        api.route::<Overview>(get(
            move |Caller(actor): Caller<ControlPlaneOverviewAccess>, uri: Uri| {
                answer(Arc::clone(&host), actor, uri, copy(), Arc::clone(&clock))
            },
        ))
        .errors(error_document)
    })
}

async fn answer(
    host: Arc<impl Sources + Send>,
    actor: ControlPlaneOverviewAccess,
    uri: Uri,
    copy: CopyTemplates,
    clock: Arc<impl Fn() -> String + Send + Sync>,
) -> WireAnswer {
    let mut audience = None;
    let mut window = None;
    for (key, value) in form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes()) {
        match &*key {
            "audience" if audience.is_none() => audience = Some(value),
            "provider-send-window" if window.is_none() => window = Some(value),
            _ => {}
        }
    }
    let reply = read::get(
        host.as_ref(),
        Some(Authenticated {
            permissions: &["catalog.view"],
            job_scope: actor.job_scope.as_ref(),
        }),
        Query {
            audience: audience.as_deref(),
            provider_send_window: window.as_deref(),
        },
        copy,
        || clock(),
    )
    .await;
    WireAnswer(match reply {
        Ok(reply) => Response::builder()
            .status(reply.status)
            .header("content-type", "application/json")
            .body(Body::from(reply.json))
            .expect("fixed JSON reply"),
        Err(_) => failure(StatusCode::INTERNAL_SERVER_ERROR),
    })
}
