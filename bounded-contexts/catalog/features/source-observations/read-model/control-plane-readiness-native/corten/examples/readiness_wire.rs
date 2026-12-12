use std::{
    io::{self, Read},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use catalog_control_plane_readiness::readiness::ReadinessEvidence;
use catalog_integration_job_corten::{
    ControlPlaneOverviewAccess, ReadinessHost, ReadinessUnavailable, control_plane_readiness_app,
};
use corten::http::{Body, Request};
use http_body_util::BodyExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tower::ServiceExt;

const PATH: &str = "/api/catalog/source-observations/integration-control-plane/readiness";
const MAX_BYTES: u64 = 128 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    evidence: Value,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    method: String,
    query: String,
    permissions: Option<Vec<String>>,
    unavailable: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Observation {
    status: u16,
    content_type: Option<String>,
    json: Option<Value>,
    empty: bool,
    reads: usize,
}

struct Fixture {
    evidence: Arc<Value>,
    unavailable: bool,
    reads: Arc<AtomicUsize>,
}

impl ReadinessHost for Fixture {
    async fn evidence(&self) -> Result<ReadinessEvidence, ReadinessUnavailable> {
        self.reads.fetch_add(1, Ordering::Relaxed);
        if self.unavailable {
            return Err(ReadinessUnavailable);
        }
        serde_json::from_value((*self.evidence).clone()).map_err(|_| ReadinessUnavailable)
    }
}

async fn fixture() -> Option<String> {
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() as u64 > MAX_BYTES {
        return None;
    }
    let Input { evidence, cases } = serde_json::from_slice(&input).ok()?;
    let evidence = Arc::new(evidence);
    let mut results = Vec::new();
    for case in cases {
        let reads = Arc::new(AtomicUsize::new(0));
        let app = control_plane_readiness_app(Fixture {
            evidence: Arc::clone(&evidence),
            unavailable: case.unavailable,
            reads: Arc::clone(&reads),
        });
        let mut request = Request::builder()
            .method(case.method.as_str())
            .uri(format!("{PATH}{}", case.query))
            .header("x-catalog-permission", "catalog.view")
            .body(Body::empty())
            .ok()?;
        if let Some(permissions) = case.permissions {
            request
                .extensions_mut()
                .insert(ControlPlaneOverviewAccess::from_resolved_actor(
                    &permissions,
                    None,
                ));
        }
        let response = app.router().oneshot(request).await.ok()?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get("content-type")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let body = response.into_body().collect().await.ok()?.to_bytes();
        let empty = body.is_empty();
        let json = if empty {
            None
        } else {
            Some(serde_json::from_slice(&body).ok()?)
        };
        results.push(Observation {
            status,
            content_type,
            json,
            empty,
            reads: reads.load(Ordering::Relaxed),
        });
    }
    serde_json::to_string(&results).ok()
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    println!(
        "{}",
        fixture()
            .await
            .ok_or("Catalog readiness wire fixture refused")?
    );
    Ok(())
}
