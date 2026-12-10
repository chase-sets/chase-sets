//! In-memory HTTP probe for synthetic mounted-route parity. No listener or DB.
use std::{
    io::{self, Read as _},
    sync::{Arc, Mutex},
};

use catalog_source_observation_run_status::public_run::{
    PublicRunQuery, PublicRunRead, PublicRunRow,
};
use catalog_source_observation_run_status_corten::{RunAccess, sync_run_app};
use corten::http::{Body, Request, header};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

const MAX_INPUT: u64 = 128 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    method: String,
    path: String,
    tenant: String,
    account: String,
    user: String,
    permissions: Vec<String>,
    parent: Option<Value>,
    children: Value,
}

#[derive(Default)]
struct Trace {
    opens: usize,
    bindings: Vec<[String; 4]>,
}

#[derive(Clone)]
struct Snapshot {
    trace: Arc<Mutex<Trace>>,
    parent: Option<Value>,
    children: Value,
}

impl PublicRunRead for Snapshot {
    type Error = serde_json::Error;

    async fn public_run(
        &mut self,
        query: PublicRunQuery<'_>,
    ) -> Result<Option<PublicRunRow>, Self::Error> {
        let [id, tenant, account, user] = query.bindings();
        self.trace
            .lock()
            .unwrap()
            .bindings
            .push(query.bindings().map(str::to_owned));
        // Mirror only the fixed statement's parent boundary, not its SQL or the
        // domain projection. Let Rust see foreign children to test defense in depth.
        let Some(parent) = self.parent.take().filter(|row| {
            row["jobId"] == id
                && row["jobKind"] == "catalog-sync-scope"
                && row["eventContext"]["tenantId"] == tenant
                && row["eventContext"]["audit"]["forAccountId"] == account
                && row["eventContext"]["audit"]["performedByUserId"] == user
        }) else {
            return Ok(None);
        };
        serde_json::from_value(json!({
            "parent": parent,
            "children": self.children.take(),
        }))
        .map(Some)
    }
}

async fn probe() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut frame = Vec::new();
    io::stdin()
        .lock()
        .take(MAX_INPUT + 1)
        .read_to_end(&mut frame)?;
    if frame.len() as u64 > MAX_INPUT {
        return Err("fixture input too large".into());
    }
    let case: Case = serde_json::from_slice(&frame)?;
    if !case
        .path
        .starts_with("/api/catalog/source-observations/catalog-sync-scope/runs/")
        || !matches!(case.method.as_str(), "GET" | "HEAD")
    {
        return Err("invalid fixture request".into());
    }
    let trace = Arc::new(Mutex::new(Trace::default()));
    let snapshot = Snapshot {
        trace: Arc::clone(&trace),
        parent: case.parent,
        children: case.children,
    };
    let router = sync_run_app(move || {
        snapshot.trace.lock().unwrap().opens += 1;
        snapshot.clone()
    })
    .router();
    let mut request = Request::builder()
        .method(case.method.as_str())
        .uri(case.path)
        .body(Body::empty())?;
    if let Some(access) =
        RunAccess::from_resolved_context(&case.permissions, case.tenant, case.account, case.user)
    {
        request.extensions_mut().insert(access);
    }
    let response = router.oneshot(request).await?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(header::CONTENT_TYPE)
        .map(|value| value.to_str())
        .transpose()?
        .map(str::to_owned);
    let body = response.into_body().collect().await?.to_bytes();
    let trace = trace.lock().unwrap();
    serde_json::to_writer(
        io::stdout().lock(),
        &json!({
            "status": status,
            "contentType": content_type,
            "body": std::str::from_utf8(&body)?,
            "opens": trace.opens,
            "bindings": trace.bindings,
        }),
    )?;
    Ok(())
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if probe().await.is_err() {
        eprintln!("Catalog sync-run HTTP fixture refused");
        std::process::exit(1);
    }
}
