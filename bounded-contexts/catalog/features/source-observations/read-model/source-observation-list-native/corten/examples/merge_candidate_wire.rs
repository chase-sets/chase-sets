use std::{
    io::{self, Read},
    sync::{Arc, Mutex},
};

use catalog_source_observation_list::merge_candidates::{Bind, Plan, Select};
use catalog_source_observation_list_corten::{
    CandidateRows, CatalogReadActor, MergeCandidateRead, merge_candidate_list_app,
};
use corten::http::{Body, Request, header::CONTENT_TYPE};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

const PATH: &str = "/api/catalog/source-observations/merge-candidates";
const MAX_BYTES: u64 = 128 * 1024;

#[derive(Deserialize)]
struct Input {
    method: String,
    query: String,
    permissions: Option<Vec<String>>,
    total: Option<i64>,
    items: Vec<Value>,
    failed: bool,
}

struct Fixture {
    rows: Mutex<Option<CandidateRows>>,
    calls: Arc<Mutex<Vec<Value>>>,
}

impl MergeCandidateRead for Fixture {
    type Error = &'static str;

    async fn select(&self, plan: &Plan<'_>) -> Result<CandidateRows, Self::Error> {
        self.calls
            .lock()
            .map_err(|_| "fixture calls")?
            .extend([record(&plan.count), record(&plan.page)]);
        self.rows
            .lock()
            .map_err(|_| "fixture rows")?
            .take()
            .ok_or("private fixture read error")
    }
}

fn record(select: &Select<'_>) -> Value {
    let parameters = select
        .parameters
        .iter()
        .map(|bind| match bind {
            Bind::Text(value) => json!(value),
            Bind::Integer(value) => json!(value),
        })
        .collect::<Vec<_>>();
    json!({"sql": select.sql, "parameters": parameters})
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    let mut bytes = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read fixture")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("fixture too large");
    }
    let input: Input = serde_json::from_slice(&bytes).map_err(|_| "invalid fixture")?;
    if !input.query.is_empty() && !input.query.starts_with('?') {
        return Err("expected only query suffix");
    }
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = merge_candidate_list_app(Fixture {
        rows: Mutex::new((!input.failed).then_some(CandidateRows {
            total: input.total,
            items: input.items,
        })),
        calls: Arc::clone(&calls),
    });
    let mut request = Request::builder()
        .method(input.method.as_str())
        .uri(format!("{PATH}{}", input.query))
        .header("x-catalog-permission", "catalog.view")
        .body(Body::empty())
        .map_err(|_| "invalid fixture request")?;
    if let Some(permissions) = input.permissions {
        request
            .extensions_mut()
            .insert(CatalogReadActor::from_resolved_permissions(permissions));
    }
    let response = app.router().oneshot(request).await.map_err(|_| "router")?;
    let status = response.status().as_u16();
    let media = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response
        .into_body()
        .collect()
        .await
        .map_err(|_| "fixture response")?
        .to_bytes();
    let text = std::str::from_utf8(&body).map_err(|_| "non-text fixture reply")?;
    let calls = calls.lock().map_err(|_| "fixture calls")?;
    println!(
        "{}",
        json!({"status": status, "contentType": media, "body": text, "statements": *calls})
    );
    Ok(())
}
