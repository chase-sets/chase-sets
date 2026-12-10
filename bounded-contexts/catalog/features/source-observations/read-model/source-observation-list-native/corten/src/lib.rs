//! Detached Catalog merge-candidate list. Composing this router requires a
//! server-resolved actor and a Catalog-owned read capability, not client headers.
mod query;

use std::{convert::Infallible, future::Future, sync::Arc};

use catalog_source_observation_list::merge_candidates::{Plan, Refusal, plan, reply};
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, Uri, request::Parts};
use corten::prelude::get;
use corten::{App, Json, JsonResponse, Route, Routes, ToJson};
use serde_json::{Value, json};

#[derive(Route)]
#[route("/api/catalog/source-observations")]
struct SourceObservations;

#[derive(Route)]
#[route("/api/catalog/source-observations/merge-candidates")]
struct MergeCandidates;

#[derive(Clone, Default)]
pub struct CatalogReadActor(Option<Vec<String>>);

impl CatalogReadActor {
    /// Call only with permissions from the authenticated server-side actor.
    pub fn from_resolved_permissions(permissions: Vec<String>) -> Self {
        Self(Some(permissions))
    }
}

impl<S: Sync> FromRequestParts<S> for CatalogReadActor {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(parts.extensions.get::<Self>().cloned().unwrap_or_default())
    }
}

pub struct CandidateRows {
    pub total: Option<i64>,
    pub items: Vec<Value>,
}

pub trait MergeCandidateRead: Send + Sync + 'static {
    type Error: Send;

    /// Resolve the owning context's count and page on its read port.
    fn select(
        &self,
        plan: &Plan<'_>,
    ) -> impl Future<Output = Result<CandidateRows, Self::Error>> + Send;
}

pub fn merge_candidate_list_app(source: impl MergeCandidateRead) -> App {
    let source = Arc::new(source);
    App::new(Routes::new()).api::<SourceObservations>(|api| {
        api.route::<MergeCandidates>(get(move |uri: Uri, actor: CatalogReadActor| {
            list(Arc::clone(&source), uri, actor)
        }))
    })
}

async fn list(
    source: Arc<impl MergeCandidateRead>,
    uri: Uri,
    actor: CatalogReadActor,
) -> JsonResponse {
    let permissions = actor
        .0
        .as_ref()
        .map(|values| values.iter().map(String::as_str).collect::<Vec<_>>());
    let query = query::first_values(uri.query().unwrap_or_default());
    let plan = match plan(permissions.as_deref(), |key| {
        query.get(key).map(String::as_str)
    }) {
        Ok(plan) => plan,
        Err(Refusal::AuthenticationRequired) => {
            return error(
                StatusCode::UNAUTHORIZED,
                "authentication_required",
                "Authentication required.",
            );
        }
        Err(Refusal::Forbidden) => {
            return error(
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                "Forbidden.",
            );
        }
    };
    if let Ok(rows) = source.select(&plan).await
        && let Ok(page) = reply(rows.total, rows.items)
    {
        return Json(Document(json!({"items": page.items, "total": page.total})))
            .with_status(StatusCode::OK);
    }
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "Internal server error.",
    )
}

#[derive(ToJson)]
#[serde(transparent)]
struct Document(Value);

fn error(status: StatusCode, code: &str, message: &str) -> JsonResponse {
    Json(Document(
        json!({"error": {"code": code, "message": message}}),
    ))
    .with_status(status)
}
