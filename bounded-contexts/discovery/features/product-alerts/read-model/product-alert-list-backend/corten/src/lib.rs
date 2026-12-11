//! Detached HTTP read. The host resolves the actor, supplies localized copy,
//! and installs its Discovery-owned SELECT capability.

use std::{future::Future, sync::Arc};

use chase_sets_discovery_product_alert_list::{ListRead, PgRow, ResolvedActor, for_actor};
use corten::{
    App, Caller, Identify, Json, JsonResponse, Local, Refused, Route, Routes, ToJson,
    http::{StatusCode, request::Parts},
    prelude::get,
};
use serde_json::{Value, json};

#[derive(Route)]
#[route("/api/marketplace/account")]
struct Account;

#[derive(Route)]
#[route("/api/marketplace/account/product-alerts")]
struct Alerts;

#[derive(Clone, Hash)]
pub struct ProductAlertListActor {
    account_id: String,
    permissions: Vec<String>,
}

impl ProductAlertListActor {
    /// Construct from server-resolved session and account membership only.
    pub fn from_resolved_actor(account_id: String, permissions: Vec<String>) -> Self {
        Self {
            account_id,
            permissions,
        }
    }

    fn resolved(&self) -> ResolvedActor<'_> {
        ResolvedActor {
            account_id: &self.account_id,
            permissions: &self.permissions,
        }
    }
}

impl<S: Sync> Identify<S> for ProductAlertListActor {
    async fn identify(parts: &Parts, _: &S) -> Result<Self, Refused> {
        parts.extensions.get::<Self>().cloned().ok_or_else(|| {
            Refused::sign_in(&Local::parse("/access/sign-in").expect("fixed local address"))
        })
    }
}

pub trait ProductAlertListSource: Send + Sync + 'static {
    type Error: Send;

    fn select(
        &self,
        plan: &ListRead<'_>,
    ) -> impl Future<Output = Result<Vec<PgRow>, Self::Error>> + Send;
}

pub struct ProductAlertListCopy {
    pub sign_in: String,
    pub forbidden: String,
}

/// Builds only the list route, without installing it into a served host.
pub fn product_alert_list_app(
    source: impl ProductAlertListSource,
    copy: ProductAlertListCopy,
) -> App {
    let source = Arc::new(source);
    let copy = Arc::new(copy);
    let errors = Arc::clone(&copy);
    App::new(Routes::new()).api::<Account>(|api| {
        api.route::<Alerts>(get(move |Caller(actor): Caller<ProductAlertListActor>| {
            list(Arc::clone(&source), actor, Arc::clone(&copy))
        }))
        .errors(move |status, reason| {
            if status == StatusCode::UNAUTHORIZED {
                problem("authentication_required", &errors.sign_in)
            } else {
                problem("request_failed", reason)
            }
        })
    })
}

async fn list(
    source: Arc<impl ProductAlertListSource>,
    actor: ProductAlertListActor,
    copy: Arc<ProductAlertListCopy>,
) -> JsonResponse {
    let Ok(plan) = for_actor(Some(actor.resolved())) else {
        return Json(problem("authorization_forbidden", &copy.forbidden))
            .with_status(StatusCode::FORBIDDEN);
    };
    if let Ok(rows) = source.select(&plan).await
        && let Ok(reply) = plan.map(rows)
        && let Ok(value) = serde_json::to_value(reply)
    {
        return Json(Document(value)).with_status(StatusCode::OK);
    }
    Json(problem("internal_error", "Internal server error."))
        .with_status(StatusCode::INTERNAL_SERVER_ERROR)
}

#[derive(ToJson)]
#[serde(transparent)]
struct Document(Value);

fn problem(code: &str, message: &str) -> Document {
    Document(json!({"error": {"code": code, "message": message}}))
}
