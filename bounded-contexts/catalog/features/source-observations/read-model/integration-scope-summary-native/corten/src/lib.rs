//! Detached Catalog scope summary handler. The host resolves permissions and
//! supplies the Catalog-owned read capability; this handler opens no database.
#![forbid(unsafe_code)]

use std::{convert::Infallible, sync::Arc};

use catalog_integration_scope_summary::{
    IntegrationScopePage, IntegrationScopeRow, ScopeListRead, scope_list_read,
};
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, Uri, request::Parts};
use corten::prelude::get;
use corten::{App, Json, JsonResponse, Route, Routes, ToJson};
use serde_json::{Value, json};

mod query;

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-scopes")]
struct IntegrationScopes;

#[derive(Clone, Copy)]
pub struct ScopeSummaryAccess(Access);

#[derive(Clone, Copy)]
enum Access {
    Anonymous,
    Forbidden,
    Admitted,
}

impl ScopeSummaryAccess {
    /// Only the host's server-resolved permissions belong in this extension.
    pub fn from_resolved_permissions(permissions: Option<&[&str]>) -> Self {
        Self(match permissions {
            None => Access::Anonymous,
            Some(permissions) if permissions.contains(&"catalog.view") => Access::Admitted,
            Some(_) => Access::Forbidden,
        })
    }

    fn refusal(self) -> Option<JsonResponse> {
        match self.0 {
            Access::Anonymous => Some(error(
                StatusCode::UNAUTHORIZED,
                "authentication_required",
                "Authentication required.",
            )),
            Access::Forbidden => Some(error(
                StatusCode::FORBIDDEN,
                "authorization_forbidden",
                "Forbidden.",
            )),
            Access::Admitted => None,
        }
    }
}

impl<S: Sync> FromRequestParts<S> for ScopeSummaryAccess {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &S) -> Result<Self, Self::Rejection> {
        Ok(parts
            .extensions
            .get::<Self>()
            .copied()
            .unwrap_or(Self(Access::Anonymous)))
    }
}

pub struct ScopeSummaryReadFailed;

pub trait ScopeSummaryReads: Send + Sync + 'static {
    fn list(
        &self,
        plan: ScopeListRead<'_>,
    ) -> impl Future<Output = Result<Vec<IntegrationScopeRow>, ScopeSummaryReadFailed>> + Send;
}

pub fn scope_summary_app(reads: impl ScopeSummaryReads) -> App {
    let reads = Arc::new(reads);
    App::new(Routes::new()).api::<IntegrationScopes>(|api| {
        api.route::<IntegrationScopes>(get(move |uri: Uri, access: ScopeSummaryAccess| {
            let reads = Arc::clone(&reads);
            async move {
                if let Some(reply) = access.refusal() {
                    return reply;
                }
                let query = query::parse(uri.query().unwrap_or_default());
                match reads.list(scope_list_read(&query)).await {
                    Ok(rows) => match serde_json::to_value(IntegrationScopePage::from(rows)) {
                        Ok(body) => Json(Document(body)).with_status(StatusCode::OK),
                        Err(_) => internal(),
                    },
                    Err(_) => internal(),
                }
            }
        }))
    })
}

#[derive(ToJson)]
#[serde(transparent)]
struct Document(Value);

fn error(status: StatusCode, code: &'static str, message: &'static str) -> JsonResponse {
    Json(Document(
        json!({ "error": { "code": code, "message": message } }),
    ))
    .with_status(status)
}

fn internal() -> JsonResponse {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "Internal server error.",
    )
}
