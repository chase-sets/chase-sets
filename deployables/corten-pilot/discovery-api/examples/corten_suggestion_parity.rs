//! HTTP adapter proof for the generated Discovery DB-profile fixture only.
use chase_sets_discovery_suggestions::NativeSuggestionReader;
use corten::http::{Body, Request, StatusCode, header};
use corten_discovery_api::native_app;
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::Value;
use std::{
    io::{self, BufRead, Write},
    time::Duration,
};
use tower::ServiceExt;
use url::Url;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Fixture {
    database_url: String,
    reader_role: String,
    database: String,
    uris: Vec<String>,
    policy_at_ms: i64,
}

fn generated(name: &str, prefix: &str, hex_len: usize) -> bool {
    name.strip_prefix(prefix).is_some_and(|suffix| suffix.len() == hex_len && suffix.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn disposable(input: &Fixture) -> bool {
    let Ok(url) = Url::parse(&input.database_url) else {
        return false;
    };
    generated(&input.reader_role, "suggest_reader_", 32)
        && generated(&input.database, "cursor_pagination_discovery_", 8)
        && url.host_str() == Some("localhost")
        && url.port().is_some_and(|port| port != 0)
        && url.username() == input.reader_role
        && url.path().strip_prefix('/') == Some(input.database.as_str())
        && !input.uris.is_empty()
        && input.uris.iter().all(|path| path == "/suggest" || path.starts_with("/suggest?"))
}

async fn run(fixture: Fixture) -> Result<Vec<Value>, &'static str> {
    if !disposable(&fixture) {
        return Err("not a disposable fixture URL");
    }
    let (reader, driver) = NativeSuggestionReader::open(&fixture.database_url).await.map_err(|_| "verified login refused")?;
    let driver = tokio::spawn(driver);
    let router = native_app(reader, move || Ok(fixture.policy_at_ms), |_| {}).router();
    let readiness = Request::get("/health/ready").body(Body::empty()).map_err(|_| "invalid readiness request")?;
    let response = router.clone().oneshot(readiness).await.map_err(|_| "readiness request failed")?;
    if response.status() == StatusCode::SERVICE_UNAVAILABLE {
        drop(router);
        driver.await.map_err(|_| "connection task failed")?.map_err(|_| "connection failed")?;
        return Err("suggestion reader unready");
    }
    if response.status() != StatusCode::OK {
        return Err("unexpected readiness response");
    }
    let mut bodies = Vec::new();
    for path in &fixture.uris {
        let request =
            Request::get(format!("/api/marketplace/items{path}")).body(Body::empty()).map_err(|_| "invalid fixture URI")?;
        let response = router.clone().oneshot(request).await.map_err(|_| "request failed")?;
        if response.status() != StatusCode::OK
            || !response
                .headers()
                .get(header::CONTENT_TYPE)
                .is_some_and(|value| value.to_str().is_ok_and(|value| value.starts_with("application/json")))
        {
            return Err("unexpected Corten suggestion response");
        }
        let body = response.into_body().collect().await.map_err(|_| "response failed")?.to_bytes();
        bodies.push(serde_json::from_slice(&body).map_err(|_| "invalid Corten suggestion JSON")?);
    }
    drop(router);
    driver.await.map_err(|_| "connection task failed")?.map_err(|_| "connection failed")?;
    Ok(bodies)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let line = line.map_err(|_| "cannot read HTTP fixture input")?;
        let fixture = serde_json::from_str(&line).map_err(|_| "invalid HTTP fixture input")?;
        let result = tokio::time::timeout(Duration::from_secs(15), run(fixture)).await.map_err(|_| "HTTP fixture timed out")?;
        serde_json::to_writer(&mut out, &result).map_err(|_| "cannot write responses")?;
        writeln!(out).and_then(|()| out.flush()).map_err(|_| "cannot finish response")?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_only_the_generated_login_and_the_suggestion_read() {
        let role = format!("suggest_reader_{}", "a".repeat(32));
        let db = "cursor_pagination_discovery_0123abcd";
        let fixture = |host, path: &str, database| Fixture {
            database_url: format!("postgresql://{role}:fixture@{host}:5678/{database}"),
            reader_role: role.clone(),
            database: db.into(),
            uris: vec![path.into()],
            policy_at_ms: 0,
        };
        assert!(disposable(&fixture("localhost", "/suggest?q=a", db)));
        assert!(!disposable(&fixture("not-loopback", "/suggest?q=a", db)));
        assert!(!disposable(&fixture("localhost", "/suggest?q=a", "postgres")));
        assert!(!disposable(&fixture("localhost", "/bulk-cart-preview", db)));
    }
}
