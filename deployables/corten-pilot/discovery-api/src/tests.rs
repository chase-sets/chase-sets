use super::*;
use chase_sets_discovery_suggestions::Suggestion;
use corten::http::{Body, Request, Response, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::sync::Mutex;
use tower::ServiceExt;

async fn send(app: App, method: &str, path: &str) -> Response {
    app.router().oneshot(Request::builder().method(method).uri(path).body(Body::empty()).unwrap()).await.unwrap()
}

async fn json_body(response: Response) -> Value {
    assert!(response.headers()[header::CONTENT_TYPE].to_str().unwrap().starts_with("application/json"));
    let body = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&body).unwrap()
}

#[tokio::test]
async fn the_exact_read_forwards_the_raw_query_and_keeps_the_json_contract() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let app = || {
        let calls = calls.clone();
        suggestion_app(move |uri| {
            calls.lock().unwrap().push(uri.query().unwrap().to_owned());
            async {
                Ok(Suggestions {
                    items: vec![Suggestion {
                        catalog_item_id: "item-1".into(),
                        slug: "ember".into(),
                        title: "Ember".into(),
                        subtitle: None,
                        category: None,
                    }],
                    count: 1,
                })
            }
        })
    };
    let raw = "%71=ignore&q=ember&limit=%31%FF";
    let path = format!("{}?{raw}", Suggest::PATH);
    let response = send(app(), "GET", &path).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        json_body(response).await,
        json!({
            "items":[{"catalogItemId":"item-1","slug":"ember","title":"Ember","subtitle":null,"category":null}],
            "count":1
        })
    );
    let head = send(app(), "HEAD", &path).await;
    assert_eq!(head.status(), StatusCode::OK);
    assert!(head.into_body().collect().await.unwrap().to_bytes().is_empty());
    assert_eq!(*calls.lock().unwrap(), [raw, raw]);
}

#[tokio::test]
async fn no_neighbor_or_write_dispatches_to_the_reader() {
    let app = || {
        suggestion_app(|_| async {
            panic!("a different path or method dispatched to the suggestions reader");
        })
    };
    for path in [
        "/api/marketplace/items",
        "/api/marketplace/items/ember",
        "/api/marketplace/items/bulk-cart-preview",
        "/api/marketplace/items/suggest/more",
    ] {
        assert_eq!(send(app(), "GET", path).await.status(), StatusCode::NOT_FOUND);
    }
    assert!(!send(app(), "POST", Suggest::PATH).await.status().is_success());
}

#[tokio::test]
async fn the_read_failure_keeps_the_platform_error_envelope() {
    let response = send(suggestion_app(|_| async { Err(NativeReadError::Query) }), "GET", Suggest::PATH).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(json_body(response).await, json!({"error":{"code":"internal_error","message":"Internal server error."}}));
}
