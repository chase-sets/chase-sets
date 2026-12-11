#[path = "wire_parity/events.rs"]
mod events;

use catalog_observation_bulk_review_corten::{
    BulkJobAccess, BulkJobReads, BulkReadFailed, bulk_job_reads_app,
};
use catalog_observation_bulk_review_status::read::Read as BulkRead;
use corten::http::{Body, Request, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    io::{self, Read},
    sync::{Arc, Mutex},
};
use tower::ServiceExt;

#[derive(Clone)]
struct Fixture(Arc<Mutex<Reads>>);

struct Reads {
    remaining: VecDeque<Value>,
    observed: Vec<Value>,
}

impl BulkJobReads for Fixture {
    async fn read(&self, query: &BulkRead) -> Result<Vec<Value>, BulkReadFailed> {
        self.rows(
            query.sql(),
            query.params().iter().map(Value::from).collect(),
        )
    }
}

impl Fixture {
    fn rows(&self, sql: &str, parameters: Vec<Value>) -> Result<Vec<Value>, BulkReadFailed> {
        let mut reads = self.0.lock().map_err(|_| BulkReadFailed)?;
        reads
            .observed
            .push(json!({ "sql": sql, "parameters": parameters }));
        let reply = reads.remaining.pop_front().ok_or(BulkReadFailed)?;
        match reply {
            Value::Array(rows) => Ok(rows),
            _ => Err(BulkReadFailed),
        }
    }
}

async fn compare(frame: Value) -> Option<Value> {
    let fixture = Fixture(Arc::new(Mutex::new(Reads {
        remaining: frame["replies"].as_array()?.clone().into(),
        observed: Vec::new(),
    })));
    let mut request = Request::builder()
        .method(frame["method"].as_str()?)
        .uri(frame["path"].as_str()?)
        // Synthetic spoofed inputs are present even in anonymous cases.
        .header("x-catalog-permission", "catalog.view")
        .header("x-tenant-id", "foreign")
        .header("x-account-id", "foreign")
        .header("x-user-id", "foreign")
        .body(Body::empty())
        .ok()?;
    if !frame["owner"].is_null() {
        let owner = &frame["owner"];
        let permissions = frame["permissions"]
            .as_array()?
            .iter()
            .map(Value::as_str)
            .collect::<Option<Vec<_>>>()?;
        request
            .extensions_mut()
            .insert(BulkJobAccess::from_resolved_context(
                &permissions,
                owner["tenantId"].as_str()?.into(),
                owner["audit"]["forAccountId"].as_str()?.into(),
                owner["audit"]["performedByUserId"].as_str()?.into(),
            ));
    }
    let event_mode = frame["mode"] == "events";
    let app = if event_mode {
        if request.method() != corten::http::Method::GET {
            return None;
        }
        if let Some(id) = frame["lastEventId"].as_str() {
            request
                .headers_mut()
                .insert("last-event-id", id.parse().ok()?);
        }
        events::app(fixture.clone())
    } else {
        bulk_job_reads_app(fixture.clone())
    };
    let response = app.router().oneshot(request).await.ok()?;
    let status = response.status().as_u16();
    let media = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let cache = response
        .headers()
        .get(header::CACHE_CONTROL)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let connection = response
        .headers()
        .get(header::CONNECTION)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response.into_body().collect().await.ok()?.to_bytes();
    let json = serde_json::from_slice::<Value>(&body).ok();
    let reads = fixture.0.lock().ok()?;
    if !reads.remaining.is_empty() {
        return None;
    }
    if event_mode {
        return Some(json!({
            "status": status, "media": media, "cache": cache, "connection": connection,
            "body": std::str::from_utf8(&body).ok()?, "reads": reads.observed,
        }));
    }
    Some(
        json!({ "status": status, "media": media, "cache": cache, "empty": body.is_empty(),
        "body": json, "reads": reads.observed }),
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    const LIMIT: u64 = 128 * 1024;
    let mut buffer = vec![];
    io::stdin().take(LIMIT + 1).read_to_end(&mut buffer)?;
    let input = (buffer.len() as u64 <= LIMIT)
        .then(|| serde_json::from_slice(&buffer).ok())
        .flatten();
    let output = tokio::task::LocalSet::new()
        .run_until(async {
            match input {
                Some(frame) => compare(frame).await,
                None => None,
            }
        })
        .await
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid synthetic bulk job wire frame",
            )
        })?;
    println!("{output}");
    Ok(())
}
