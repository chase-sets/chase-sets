use super::*;
use chase_sets_discovery_suggestions::Suggestion;
use corten::http::{Body, Request, Response, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::sync::Mutex;
use tower::ServiceExt;

#[derive(Clone, Default)]
struct PageRead(Arc<Mutex<Vec<String>>>);

impl ItemPageRead for PageRead {
    type Error = ();

    async fn rows(&self, select: chase_sets_discovery_item_page::ItemPageSelect<'_>) -> Result<Vec<Value>, ()> {
        let [key] = select.params();
        self.0.lock().unwrap().push(key.to_owned());
        match key {
            "broken" => Err(()),
            "hit" => Ok(vec![json!({
                "catalog_item_id":"fixture-id", "slug":"hit", "language_code":"en", "title_i18n":{},
                "title":"Fixture", "display_badges":[], "description_i18n":{}, "description":"",
                "subtitle_i18n":null, "subtitle":null, "blueprint":null, "blueprint_id":null, "image_fallback":null,
                "status":"published", "field_values":[], "categories":[], "tags":[], "image_urls":[],
                "product_asset_sets":[], "product_schema":{}, "updated_at":"2026-12-03 12:00:00+00"
            })]),
            _ => Ok(vec![]),
        }
    }
}

#[tokio::test]
async fn composed_reads_preserve_the_literal_route_and_decode_only_the_page_reference() {
    let read = PageRead::default();
    let app = || {
        with_item_page(
            suggestion_app(|uri| async move {
                assert_eq!(uri.path(), SUGGEST_PATH);
                Ok(Suggestions { items: vec![], count: 0 })
            }),
            read.clone(),
        )
    };
    let response = send(app(), "GET", SUGGEST_PATH).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(json_body(response).await, json!({"items":[], "count":0}));
    assert!(read.0.lock().unwrap().is_empty());

    for (method, reference, status) in [
        ("GET", "p%2Fq", StatusCode::NOT_FOUND),
        ("GET", "hit", StatusCode::OK),
        ("HEAD", "hit", StatusCode::OK),
        ("HEAD", "missing", StatusCode::NOT_FOUND),
        ("GET", "broken", StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let response = send(app(), method, &format!("/api/marketplace/items/{reference}")).await;
        assert_eq!(response.status(), status);
        assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
        // Hono sets no Cache-Control on the public item-page route.
        assert_eq!(response.headers()[header::CACHE_CONTROL], "private, no-cache");
        if method == "HEAD" {
            assert!(response.into_body().collect().await.unwrap().to_bytes().is_empty());
        } else if status == StatusCode::NOT_FOUND {
            assert_eq!(json_body(response).await, json!({"error":{"code":"not_found","message":"Item not found."}}));
            assert_eq!(*read.0.lock().unwrap(), ["p/q"]);
        } else if status == StatusCode::OK {
            assert_eq!(json_body(response).await["catalog_item_id"], "fixture-id");
        } else {
            assert_eq!(json_body(response).await, json!({"error":{"code":"internal_error","message":"Internal server error."}}));
        }
    }

    read.0.lock().unwrap().clear();
    // Hono accepts this encoded prefix and returns 404 for unsupported POST.
    assert_eq!(send(app(), "GET", "/api/%6darketplace/items/hit").await.status(), StatusCode::NOT_FOUND);
    let wrong_method = send(app(), "POST", "/api/marketplace/items/hit").await;
    assert_eq!(wrong_method.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert!(read.0.lock().unwrap().is_empty());
}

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
