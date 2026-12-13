use catalog_integration_scope_summary::{IntegrationScopeRow, ScopeListRead};
use catalog_integration_scope_summary_corten::{
    ScopeSummaryAccess, ScopeSummaryReadFailed, ScopeSummaryReads, scope_summary_app,
};
use corten::http::{Body, Request, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::io::{self, Read};
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

struct Reads {
    rows: Mutex<Option<Vec<IntegrationScopeRow>>>,
    observed: Arc<Mutex<Option<Value>>>,
}

impl ScopeSummaryReads for Reads {
    async fn list(
        &self,
        plan: ScopeListRead<'_>,
    ) -> Result<Vec<IntegrationScopeRow>, ScopeSummaryReadFailed> {
        let previous = self.observed.lock().unwrap().replace(json!(plan));
        assert!(previous.is_none(), "more than one summary read");
        self.rows
            .lock()
            .unwrap()
            .take()
            .ok_or(ScopeSummaryReadFailed)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let cases: Vec<Value> = serde_json::from_str(&input)?;
    let mut output = Vec::new();
    for case in cases {
        let observed = Arc::new(Mutex::new(None));
        let app = scope_summary_app(Reads {
            // A null row set deliberately refuses at the read port.
            rows: Mutex::new(serde_json::from_value(case["rows"].clone())?),
            observed: Arc::clone(&observed),
        });
        let target = format!(
            "/api/catalog/source-observations/integration-scopes{}",
            case["query"].as_str().ok_or("query must be a string")?
        );
        let mut request = Request::builder()
            .method(case["method"].as_str().ok_or("method must be a string")?)
            .uri(target)
            // Deliberately present even when the resolved permission is absent.
            .header("x-catalog-permission", "catalog.view")
            .body(Body::empty())?;
        if let Some(permissions) = case["permissions"].as_array() {
            let permissions = permissions
                .iter()
                .map(|value| value.as_str().ok_or("permission must be a string"))
                .collect::<Result<Vec<_>, _>>()?;
            request
                .extensions_mut()
                .insert(ScopeSummaryAccess::from_resolved_permissions(Some(
                    &permissions,
                )));
        }
        let response = app.router().oneshot(request).await?;
        let status = response.status().as_u16();
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .map(|value| value.to_str())
            .transpose()?
            .map(str::to_owned);
        let bytes = response.into_body().collect().await?.to_bytes();
        let body = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)?
        };
        output.push(json!({
            "status": status,
            "contentType": content_type,
            "body": body,
            "statement": observed.lock().unwrap().take(),
        }));
    }
    serde_json::to_writer(io::stdout(), &output)?;
    Ok(())
}
