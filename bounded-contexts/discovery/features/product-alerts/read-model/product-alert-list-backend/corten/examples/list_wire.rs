use std::{
    io::{self, Read},
    sync::{Arc, Mutex},
};

use chase_sets_discovery_product_alert_list::{ListRead, PgRow};
use corten::http::{Body, Request};
use discovery_product_alert_list_corten::{
    ProductAlertListActor, ProductAlertListCopy, ProductAlertListSource, product_alert_list_app,
};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use tower::ServiceExt;

const PATH: &str =
    "/api/marketplace/account/product-alerts?accountId=acc_wrong&includeDeleted=true";
const MAX_BYTES: u64 = 128 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Actor {
    account_id: String,
    permissions: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    actor: Option<Actor>,
    method: String,
    rows: Vec<PgRow>,
    fail_read: bool,
    sign_in: String,
    forbidden: String,
}

struct Fixture {
    rows: Mutex<Option<Vec<PgRow>>>,
    calls: Arc<Mutex<Vec<Value>>>,
    fail_read: bool,
}

impl ProductAlertListSource for Fixture {
    type Error = &'static str;

    async fn select(&self, plan: &ListRead<'_>) -> Result<Vec<PgRow>, Self::Error> {
        let (sql, (account, deleted)) = plan.statement();
        self.calls
            .lock()
            .map_err(|_| "fixture calls")?
            .push(json!({"sql": sql, "params": [account, deleted]}));
        if self.fail_read {
            return Err("private fixture database error");
        }
        self.rows
            .lock()
            .map_err(|_| "fixture rows")?
            .take()
            .ok_or("unexpected second query")
    }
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
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = product_alert_list_app(
        Fixture {
            rows: Mutex::new(Some(input.rows)),
            calls: Arc::clone(&calls),
            fail_read: input.fail_read,
        },
        ProductAlertListCopy {
            sign_in: input.sign_in,
            forbidden: input.forbidden,
        },
    );
    let mut request = Request::builder()
        .method(input.method.as_str())
        .uri(PATH)
        .header("x-account-id", "acc_wrong")
        .body(Body::empty())
        .map_err(|_| "invalid fixture request")?;
    if let Some(actor) = input.actor {
        request
            .extensions_mut()
            .insert(ProductAlertListActor::from_resolved_actor(
                actor.account_id,
                actor.permissions,
            ));
    }
    let response = app.router().oneshot(request).await.map_err(|_| "router")?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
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
        json!({"status": status, "contentType": content_type, "body": text, "calls": *calls})
    );
    Ok(())
}
