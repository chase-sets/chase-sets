use std::{
    future::{Future, ready},
    pin::pin,
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
};

use catalog_control_plane_readiness::overview::read::{
    ActiveSnapshot, JobScope,
    job_source::{IntegrationJobReads, Row},
};
use catalog_integration_job_corten::{
    IntegrationJobAccess, IntegrationSnapshotHost, SnapshotUnavailable,
    integration_job_snapshots_app,
};
use chase_sets_platform_runtime::{DurableJobReadBindings, DurableJobReadConnection};
use corten::http::{Body, Request};
use http_body_util::BodyExt;
use serde_json::{Value, json, value::RawValue};
use tower::ServiceExt;

const PATH: &str = "/api/catalog/source-observations/integration-jobs";
const ID: &str = "job/%+";
const TIME: &str = "2026-12-10T12:00:00.000Z";
type Statement = (String, Value);

#[derive(Clone, Default)]
struct Fixture {
    rows: Vec<Value>,
    statements: Arc<Mutex<Vec<Statement>>>,
    fail: bool,
}

impl IntegrationSnapshotHost for Fixture {
    async fn active(&self, scope: &JobScope) -> Result<ActiveSnapshot, SnapshotUnavailable> {
        run_ready(
            IntegrationJobReads::from_installed_extensions(false).active(self.clone(), scope, || 0),
        )
        .map_err(|_| SnapshotUnavailable)
    }

    async fn detail(
        &self,
        scope: &JobScope,
        job_id: &str,
    ) -> Result<Option<Box<RawValue>>, SnapshotUnavailable> {
        run_ready(
            IntegrationJobReads::from_installed_extensions(false).detail(
                self.clone(),
                job_id,
                scope,
                || 0,
            ),
        )
        .map_err(|_| SnapshotUnavailable)
    }
}

// Only this in-memory fixture is immediate; a real host must await its own I/O.
fn run_ready<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("the synthetic SELECT must complete synchronously"),
    }
}

impl DurableJobReadConnection for Fixture {
    type Row = Row;
    type Error = SnapshotUnavailable;

    fn select_jobs(
        &mut self,
        sql: &str,
        bindings: DurableJobReadBindings<'_>,
    ) -> impl Future<Output = Result<Vec<Row>, SnapshotUnavailable>> {
        let values = match bindings {
            DurableJobReadBindings::JobId(id) => json!([id]),
            DurableJobReadBindings::Scoped {
                job_kinds,
                scope,
                limit,
            } => json!([
                job_kinds,
                scope.tenant_id,
                scope.for_account_id,
                scope.performed_by_user_id,
                limit
            ]),
            _ => panic!("expected a fixed Catalog snapshot read"),
        };
        self.statements
            .lock()
            .unwrap()
            .push((sql.to_owned(), values));
        ready(if self.fail {
            Err(SnapshotUnavailable)
        } else {
            std::mem::take(&mut self.rows)
                .into_iter()
                .map(|row| serde_json::from_value(row).map_err(|_| SnapshotUnavailable))
                .collect()
        })
    }
}

fn row(id: &str, owner: &str) -> Value {
    json!({
        "job_id": id, "job_kind": "import", "status": "queued",
        "event_context": {
            "tenantId": "tenant", "audit": {"forAccountId": "account", "performedByUserId": owner}
        },
        "payload": {"action": "import", "scope": {"provider": "tcgdex"}},
        "progress": {"phase": "queued"},
        "created_at": TIME, "updated_at": TIME
    })
}

async fn request(
    fixture: &Fixture,
    method: &str,
    suffix: &str,
    permissions: Option<&[&str]>,
) -> (u16, String) {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("{PATH}/{suffix}"))
        .header("x-catalog-permission", "catalog.view")
        .header("x-user-id", "user")
        .body(Body::empty())
        .unwrap();
    if let Some(permissions) = permissions {
        let actor = IntegrationJobAccess::from_resolved_context(
            permissions,
            "tenant".into(),
            "account".into(),
            "user".into(),
        )
        .unwrap();
        request.extensions_mut().insert(actor);
    }
    let response = integration_job_snapshots_app(fixture.clone())
        .router()
        .oneshot(request)
        .await
        .unwrap();
    assert_eq!(response.headers()["content-type"], "application/json");
    let status = response.status().as_u16();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.into()).unwrap())
}

#[tokio::test]
async fn literal_active_get_and_head_run_the_scoped_read_not_detail() {
    let fixture = Fixture {
        rows: std::iter::once(row("foreign", "other"))
            .chain((1..=50).map(|index| row(&index.to_string(), "user")))
            .collect(),
        ..Fixture::default()
    };
    let suffix = "active?jobId=foreign&limit=1&tenantId=other&actor=other";
    let allowed = Some(&["catalog.view"][..]);
    let (status, body) = request(&fixture, "GET", suffix, allowed).await;
    assert_eq!(status, 200);
    let document: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(document.as_object().unwrap().len(), 4);
    assert_eq!(document["count"], 49);
    assert_eq!(document["total"], 49);
    assert_eq!(document["completeness"], "incomplete");
    let items = document["items"].as_array().unwrap();
    assert_eq!(items.len(), 49);
    assert_eq!(items.first().unwrap()["jobId"], "1");
    assert_eq!(items.last().unwrap()["jobId"], "49");
    assert_eq!(
        request(&fixture, "HEAD", suffix, allowed).await,
        (200, String::new())
    );
    let statements = fixture.statements.lock().unwrap();
    assert_eq!(statements.len(), 2);
    for (sql, binds) in statements.iter() {
        assert!(sql.contains("FROM catalog_source_observation_integration_durable_jobs"));
        assert!(sql.ends_with("LIMIT $5"));
        assert_eq!(
            binds,
            &json!([["import", "reapply"], "tenant", "account", "user", 51])
        );
    }
}

#[tokio::test]
async fn empty_active_snapshot_is_complete_when_the_owner_found_no_jobs() {
    let fixture = Fixture::default();
    let (status, body) = request(&fixture, "GET", "active", Some(&["catalog.view"])).await;
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&body).unwrap(),
        json!({"items": [], "count": 0, "total": 0, "completeness": "complete"})
    );
    assert_eq!(fixture.statements.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn opaque_detail_id_and_bodyless_head_use_the_same_owner_read() {
    let fixture = Fixture {
        rows: vec![row(ID, "user")],
        ..Fixture::default()
    };
    let allowed = Some(&["catalog.view"][..]);
    let (status, body) = request(&fixture, "GET", "job%2F%25+?actor=other", allowed).await;
    assert_eq!(status, 200);
    let job: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(job["jobId"], ID);
    assert_eq!(job["scope"], json!({"provider": "tcgdex"}));
    assert_eq!(
        request(&fixture, "HEAD", "job%2F%25+", allowed).await,
        (200, String::new())
    );
    let statements = fixture.statements.lock().unwrap();
    assert_eq!(statements.len(), 2);
    for (sql, binds) in statements.iter() {
        assert!(sql.ends_with(
            "FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1"
        ));
        assert_eq!(binds, &json!([ID]));
    }
}

#[tokio::test]
async fn denied_requests_do_not_dispatch_either_statement() {
    let fixture = Fixture::default();
    for suffix in ["active", "job%2F%25+"] {
        for (permissions, status, code) in [
            (None, 401, "authentication_required"),
            (
                Some(&["catalog.manage"][..]),
                403,
                "authorization_forbidden",
            ),
        ] {
            let (actual, body) = request(&fixture, "GET", suffix, permissions).await;
            assert_eq!(actual, status);
            assert_eq!(
                serde_json::from_str::<Value>(&body).unwrap()["error"]["code"],
                code
            );
            assert_eq!(
                request(&fixture, "HEAD", suffix, permissions).await,
                (status, String::new())
            );
        }
    }
    assert!(fixture.statements.lock().unwrap().is_empty());
}

#[tokio::test]
async fn foreign_and_missing_detail_are_indistinguishable_and_failures_are_sanitized() {
    let allowed = Some(&["catalog.view"][..]);
    for rows in [vec![], vec![row(ID, "other")]] {
        let fixture = Fixture {
            rows,
            ..Fixture::default()
        };
        let (status, body) = request(&fixture, "GET", "job%2F%25+", allowed).await;
        assert_eq!(status, 404);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"error": {"code": "not_found", "message": "Integration job was not found."}})
        );
    }
    let fixture = Fixture {
        fail: true,
        ..Fixture::default()
    };
    for suffix in ["active", "job%2F%25+"] {
        let (status, body) = request(&fixture, "GET", suffix, allowed).await;
        assert_eq!(status, 500);
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({"error": {"code": "internal_error", "message": "Internal server error."}})
        );
    }
}
