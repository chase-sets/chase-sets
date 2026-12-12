use std::sync::{Arc, Mutex};

use catalog_source_observation_run_status::public_run::{
    PublicRunQuery, PublicRunRead, PublicRunRow,
};
use catalog_source_observation_run_status_corten::{RunAccess, sync_run_app};
use corten::{
    Router,
    http::{Body, Request, Response, header},
};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

const PATH: &str = "/api/catalog/source-observations/catalog-sync-scope/runs/";
const ENCODED_ID: &str = "run%2F%25+";
const ID: &str = "run/%+";
const TIME: &str = "2026-01-02T03:04:05.000Z";

#[derive(Clone, Default)]
struct Trace {
    opens: usize,
    queries: Vec<[String; 4]>,
}

#[derive(Clone, Default)]
struct Read {
    trace: Arc<Mutex<Trace>>,
    fail: bool,
}

impl PublicRunRead for Read {
    type Error = &'static str;

    async fn public_run(
        &mut self,
        query: PublicRunQuery<'_>,
    ) -> Result<Option<PublicRunRow>, Self::Error> {
        let binding = query.bindings();
        self.trace
            .lock()
            .unwrap()
            .queries
            .push(binding.map(str::to_owned));
        if self.fail {
            return Err("synthetic private storage diagnostics");
        }
        Ok((binding == [ID, "tenant", "account", "user"]).then(|| {
            serde_json::from_value(json!({
                "parent": {
                    "jobId": ID,
                    "jobKind": "catalog-sync-scope",
                    "eventContext": {
                        "tenantId": "tenant",
                        "audit": {"forAccountId": "account", "performedByUserId": "user"},
                    },
                    "status": "queued",
                    "payload": {"scope": {"id": "fixture"}, "selectedUnits": [], "preview": {}},
                    "createdAt": TIME,
                    "updatedAt": TIME
                },
                "children": {}
            }))
            .unwrap()
        }))
    }
}

impl Read {
    fn router(&self) -> Router {
        let read = self.clone();
        sync_run_app(move || {
            read.trace.lock().unwrap().opens += 1;
            read.clone()
        })
        .router()
    }

    fn assert_queries(&self, queries: &[[&str; 4]]) {
        let trace = self.trace.lock().unwrap();
        assert_eq!(trace.queries, queries);
        assert_eq!(trace.opens, queries.len());
    }
}

fn actor(permissions: &[&str], owner: [&str; 3]) -> Option<RunAccess> {
    let [tenant, account, user] = owner.map(str::to_owned);
    RunAccess::from_resolved_context(permissions, tenant, account, user)
}

async fn send(router: &Router, method: &str, suffix: &str, actor: Option<RunAccess>) -> Response {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("{PATH}{suffix}"))
        .header("x-catalog-permission", "catalog.view")
        .header("x-tenant-id", "tenant")
        .body(Body::empty())
        .unwrap();
    if let Some(actor) = actor {
        request.extensions_mut().insert(actor);
    }
    router.clone().oneshot(request).await.unwrap()
}

async fn assert_json(response: Response, status: u16, expected: Option<Value>) {
    assert_eq!(response.status().as_u16(), status);
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert!(!response.headers().contains_key(header::LOCATION));
    let body = response.into_body().collect().await.unwrap().to_bytes();
    match expected {
        Some(value) => assert_eq!(serde_json::from_slice::<Value>(&body).unwrap(), value),
        None => assert!(body.is_empty(), "HEAD has a payload"),
    }
}

fn error(code: &str, message: &str) -> Value {
    json!({"error": {"code": code, "message": message}})
}

#[tokio::test]
async fn owner_get_projects_full_response_and_head_is_bodyless() {
    let read = Read::default();
    let router = read.router();
    for method in ["GET", "HEAD"] {
        let response = send(
            &router,
            method,
            &format!("{ENCODED_ID}?tenantId=other&accountId=other&userId=other"),
            actor(&["catalog.view"], ["tenant", "account", "user"]),
        )
        .await;
        assert_json(response, 200, (method == "GET").then(|| json!({
            "syncRunId": ID,
            "scope": {"id": "fixture"},
            "status": "queued",
            "progress": {
                "childJobs": {
                    "total": 0, "queued": 0, "running": 0, "completed": 0, "partial": 0,
                    "failed": 0, "cancelled": 0, "stale": 0
                },
                "providerTargets": {"completed": 0, "total": 0}
            },
            "selectedUnits": [], "childJobs": [], "preview": {}, "errorMessage": null,
            "consistency": {
                "duplicateSubmissionPolicy": "reuse-active-sync-run",
                "childScopePolicy": "deterministic-from-provider-participation-preview",
                "profileSnapshotPolicy": "selected-active-provider-units-snapshotted-at-enqueue",
                "childRetryResumeCancelPolicy": "delegated-to-provider-import-jobs",
                "partialFailurePolicy": "visible-per-provider-child-job"
            },
            "createdAt": TIME, "updatedAt": TIME
        }))).await;
    }
    read.assert_queries(&[[ID, "tenant", "account", "user"]; 2]);
}

#[tokio::test]
async fn no_authorized_context_means_no_open_for_get_or_head() {
    let read = Read::default();
    let router = read.router();
    for method in ["GET", "HEAD"] {
        for (access, status, body) in [
            (
                None,
                401,
                error("authentication_required", "Authentication required."),
            ),
            (
                actor(&["catalog.view"], ["tenant", "", "user"]),
                401,
                error("authentication_required", "Authentication required."),
            ),
            (
                actor(&["catalog.manage"], ["tenant", "account", "user"]),
                403,
                error("authorization_forbidden", "Forbidden."),
            ),
        ] {
            let response = send(&router, method, ENCODED_ID, access).await;
            assert_json(response, status, (method == "GET").then_some(body)).await;
        }
    }
    read.assert_queries(&[]);
}

#[tokio::test]
async fn wrong_owner_and_missing_use_identical_not_found() {
    let read = Read::default();
    let router = read.router();
    let cases = [
        (ENCODED_ID, ID, ["other", "account", "user"]),
        (ENCODED_ID, ID, ["tenant", "other", "user"]),
        (ENCODED_ID, ID, ["tenant", "account", "other"]),
        ("run%252F%25+", "run%2F%+", ["tenant", "account", "user"]),
        (
            "run%FF%20-%41",
            "run%FF%20-A",
            ["tenant", "account", "user"],
        ),
        ("missing", "missing", ["tenant", "account", "user"]),
    ];
    for (suffix, _, owner) in cases {
        let response = send(&router, "GET", suffix, actor(&["catalog.view"], owner)).await;
        assert_json(
            response,
            404,
            Some(error("not_found", "Catalog sync run was not found.")),
        )
        .await;
    }
    let response = send(
        &router,
        "HEAD",
        "missing",
        actor(&["catalog.view"], ["tenant", "account", "user"]),
    )
    .await;
    assert_json(response, 404, None).await;
    let mut queries: Vec<_> = cases
        .into_iter()
        .map(|(_, id, [tenant, account, user])| [id, tenant, account, user])
        .collect();
    queries.push(["missing", "tenant", "account", "user"]);
    read.assert_queries(&queries);
}

#[tokio::test]
async fn storage_failure_is_sanitized() {
    let read = Read {
        fail: true,
        ..Read::default()
    };
    let response = send(
        &read.router(),
        "GET",
        ENCODED_ID,
        actor(&["catalog.view"], ["tenant", "account", "user"]),
    )
    .await;
    assert_json(
        response,
        500,
        Some(error("internal_error", "Internal server error.")),
    )
    .await;
    read.assert_queries(&[[ID, "tenant", "account", "user"]]);
}

#[tokio::test]
async fn mutation_and_nested_routes_do_not_open_storage() {
    let read = Read::default();
    let router = read.router();
    for (method, suffix) in [
        ("POST", ID),
        ("PUT", ENCODED_ID),
        ("POST", ENCODED_ID),
        ("GET", "run/retry"),
    ] {
        let response = send(
            &router,
            method,
            suffix,
            actor(&["catalog.view"], ["tenant", "account", "user"]),
        )
        .await;
        assert!(response.status().is_client_error() || response.status().as_u16() == 501);
    }
    read.assert_queries(&[]);
}
