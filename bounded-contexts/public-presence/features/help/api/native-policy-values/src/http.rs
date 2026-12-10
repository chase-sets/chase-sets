use crate::{
    CACHE_CONTROL, CommercialTermsPolicy, OwnedPolicyWindows, PlatformOperationsPolicy,
    PublicPolicyReadError, SettlementPolicy, read,
};
use corten::http::{Body, HeaderValue, Response, StatusCode, header};
use corten::prelude::get;
use corten::{App, Route, Routes};
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Route)]
#[route("/api/public-presence/policy-values")]
struct PolicyValues;

pub const POLICY_VALUES_PATH: &str = PolicyValues::PATH;

/// No credential, pool, selector, or route registration is inferred here.
/// The caller supplies three owned read capabilities and a server clock.
pub fn app<C, S, O, Clock>(
    commercial: Arc<C>,
    settlement: Arc<S>,
    operations: Arc<O>,
    clock: Clock,
) -> App
where
    C: OwnedPolicyWindows<CommercialTermsPolicy> + Send + 'static,
    S: OwnedPolicyWindows<SettlementPolicy> + Send + 'static,
    O: OwnedPolicyWindows<PlatformOperationsPolicy> + Send + 'static,
    Clock: Fn() -> String + Send + Sync + Clone + 'static,
{
    App::new(Routes::new()).api::<PolicyValues>(|routes| {
        routes.route::<PolicyValues>(get(move || {
            let (commercial, settlement, operations, clock) = (
                commercial.clone(),
                settlement.clone(),
                operations.clone(),
                clock.clone(),
            );
            async move { respond(read(&*commercial, &*settlement, &*operations, clock).await) }
        }))
    })
}

fn respond(result: Result<Value, PublicPolicyReadError>) -> Response {
    let (status, value) = match result {
        Ok(value) => (StatusCode::OK, value),
        Err(PublicPolicyReadError::ValidationFailed { message, .. }) => (
            StatusCode::BAD_REQUEST,
            json!({"error":{"code":"validation_failed","message":message}}),
        ),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":{"code":"internal_error","message":"Internal server error."}}),
        ),
    };
    let mut response = Response::new(Body::from(value.to_string()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    if status == StatusCode::OK {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static(CACHE_CONTROL),
        );
    }
    response
}
