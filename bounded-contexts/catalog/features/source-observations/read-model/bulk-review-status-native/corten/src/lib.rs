//! Detached Catalog bulk-job reads. No host, pool, selector or session is
//! created here. The mounting host supplies the effective actor context.
mod request;

use std::{convert::Infallible, sync::Arc};

use catalog_observation_bulk_review_status::{
    Owner, ReadStage,
    list::{InvalidList, ListRead, plan, plan_failed},
    outcome::{admitted_last_event, terminal_promotion},
    read::Read,
    status_from_row,
};
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, Uri, request::Parts};
use corten::prelude::get;
use corten::{App, Json, JsonResponse, Route, Routes, ToJson};
use serde_json::{Value, json};

#[derive(Route)]
#[route("/api/catalog/source-observations/bulk-jobs")]
struct BulkJobs;

#[derive(Route)]
#[route("/api/catalog/source-observations/bulk-jobs/{selector}")]
struct ReadJob {
    selector: String,
}

#[derive(Route)]
#[route("/api/catalog/source-observations/bulk-jobs/{selector}/outcome")]
struct ReadOutcome {
    selector: String,
}

#[derive(Route)]
#[route("/api/catalog/source-observations/merge-candidate-bulk-jobs")]
struct CandidateBulkJobs;

#[derive(Route)]
#[route("/api/catalog/source-observations/merge-candidate-bulk-jobs/failed")]
struct FailedCandidateJobs;

#[derive(Clone, Default)]
pub struct BulkJobAccess(Option<Actor>);

#[derive(Clone)]
struct Actor {
    can_view: bool,
    tenant: String,
    account: String,
    user: String,
}

impl Actor {
    fn owner(&self) -> Owner<'_> {
        Owner {
            tenant: &self.tenant,
            account: &self.account,
            user: &self.user,
        }
    }
}

impl BulkJobAccess {
    fn admitted(&self) -> Result<&Actor, JsonResponse> {
        let Some(actor) = &self.0 else {
            return Err(error(
                StatusCode::UNAUTHORIZED,
                "authentication_required",
                "Authentication required.",
            ));
        };
        if !actor.can_view {
            return Err(error(
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                "Forbidden.",
            ));
        }
        Ok(actor)
    }

    /// Check the same resolved actor and permission before opening a read stream.
    pub fn read_owner(&self) -> Result<Owner<'_>, JsonResponse> {
        self.admitted().map(Actor::owner)
    }

    /// Install only from the authenticated Catalog actor and effective
    /// EventStoreContext, never from request headers or query inputs.
    pub fn from_resolved_context(
        permissions: &[impl AsRef<str>],
        tenant: String,
        account: String,
        user: String,
    ) -> Self {
        if tenant.is_empty() || account.is_empty() || user.is_empty() {
            return Self::default();
        }
        Self(Some(Actor {
            can_view: permissions
                .iter()
                .any(|permission| permission.as_ref() == "catalog.view"),
            tenant,
            account,
            user,
        }))
    }
}

impl<S: Sync> FromRequestParts<S> for BulkJobAccess {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(parts.extensions.get::<Self>().cloned().unwrap_or_default())
    }
}

pub struct BulkReadFailed;

/// Receives only a fixed Catalog read with typed parameters chosen by
/// the owner. Return raw rows in query order with incumbent timestamp format.
pub trait BulkJobReads: Send + Sync + 'static {
    fn read(&self, query: &Read)
    -> impl Future<Output = Result<Vec<Value>, BulkReadFailed>> + Send;
}

pub fn bulk_job_reads_app(port: impl BulkJobReads) -> App {
    let port = Arc::new(port);
    let failed_port = Arc::clone(&port);
    App::new(Routes::new())
        .api::<BulkJobs>(|api| {
            let outcome_port = Arc::clone(&port);
            api.route::<ReadJob>(get(move |uri: Uri, access: BulkJobAccess| {
                let port = Arc::clone(&port);
                async move {
                    let actor = match access.admitted() {
                        Ok(actor) => actor,
                        Err(response) => return response,
                    };
                    let selector =
                        request::matched_segment(uri.path().rsplit('/').next().unwrap_or_default());
                    if selector == "active" {
                        return list(&*port, actor.owner(), uri.query().unwrap_or_default()).await;
                    }
                    detail(&*port, actor.owner(), &request::segment_id(&selector)).await
                }
            }))
            .route::<ReadOutcome>(get(move |uri: Uri, access: BulkJobAccess| {
                let port = Arc::clone(&outcome_port);
                async move {
                    let actor = match access.admitted() {
                        Ok(actor) => actor,
                        Err(response) => return response,
                    };
                    let segment =
                        request::matched_segment(uri.path().rsplit('/').nth(1).unwrap_or_default());
                    outcome(&*port, actor.owner(), &request::segment_id(&segment)).await
                }
            }))
        })
        .api::<CandidateBulkJobs>(|api| {
            api.route::<FailedCandidateJobs>(get(move |uri: Uri, access: BulkJobAccess| {
                let port = Arc::clone(&failed_port);
                async move {
                    let actor = match access.admitted() {
                        Ok(actor) => actor,
                        Err(response) => return response,
                    };
                    let query = request::ListQuery::parse(uri.query().unwrap_or_default());
                    let Some(read) = plan_failed(query.filter().scope_record_id, actor.owner())
                    else {
                        return error(
                            StatusCode::BAD_REQUEST,
                            "scope_required",
                            "A scope record ID is required to list failed candidate jobs.",
                        );
                    };
                    finish_list(&*port, read).await
                }
            }))
        })
}

async fn list(port: &impl BulkJobReads, owner: Owner<'_>, query: &str) -> JsonResponse {
    let query = request::ListQuery::parse(query);
    let read = match plan(query.filter(), owner) {
        Ok(read) => read,
        Err(InvalidList::Filter) => {
            return error(
                StatusCode::BAD_REQUEST,
                "invalid_filter",
                "Use a supported candidate job kind and scope record ID. Only completed jobs accept a status filter or page cursor.",
            );
        }
        Err(InvalidList::Cursor) => {
            return error(
                StatusCode::BAD_REQUEST,
                "invalid_cursor",
                "The completed-job page cursor is invalid.",
            );
        }
    };
    finish_list(port, read).await
}

async fn finish_list(port: &impl BulkJobReads, read: ListRead<'_>) -> JsonResponse {
    match port.read(read.query()).await {
        Ok(rows) => match read.finish(&rows) {
            Ok(body) => reply(StatusCode::OK, body),
            Err(_) => internal(),
        },
        Err(_) => internal(),
    }
}

async fn detail(port: &impl BulkJobReads, owner: Owner<'_>, id: &str) -> JsonResponse {
    let query = Read::status(id);
    for stage in [ReadStage::Observation, ReadStage::MergeCandidate] {
        match port.read(&query).await {
            Ok(rows) => {
                if let Some(row) = rows.first() {
                    match status_from_row(stage, owner, row) {
                        Ok(Some(job)) => return reply(StatusCode::OK, job),
                        Err(_) => return internal(),
                        Ok(None) => {}
                    }
                }
            }
            Err(_) => return internal(),
        }
    }
    not_found()
}

async fn outcome(port: &impl BulkJobReads, owner: Owner<'_>, id: &str) -> JsonResponse {
    let rows = match port.read(&Read::status(id)).await {
        Ok(rows) => rows,
        Err(_) => return internal(),
    };
    let query = match rows
        .first()
        .map(|row| admitted_last_event(owner, id, row))
        .transpose()
    {
        Ok(Some(Some(query))) => query,
        Ok(_) => return not_found(),
        Err(_) => return internal(),
    };
    let rows = match port.read(&query).await {
        Ok(rows) => rows,
        Err(_) => return internal(),
    };
    match terminal_promotion(id, rows.first()) {
        Ok(Some(outcome)) => reply(StatusCode::OK, json!({ "outcome": outcome })),
        Ok(None) => reply(StatusCode::ACCEPTED, json!({ "outcome": null })),
        Err(_) => internal(),
    }
}

fn not_found() -> JsonResponse {
    error(
        StatusCode::NOT_FOUND,
        "not_found",
        "Bulk job was not found.",
    )
}

#[derive(ToJson)]
#[serde(transparent)]
struct Document(Value);

fn reply(status: StatusCode, body: Value) -> JsonResponse {
    Json(Document(body)).with_status(status)
}

fn error(status: StatusCode, code: &str, message: &str) -> JsonResponse {
    reply(
        status,
        json!({ "error": { "code": code, "message": message } }),
    )
}

fn internal() -> JsonResponse {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "Internal server error.",
    )
}
