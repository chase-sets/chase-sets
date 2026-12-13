use std::sync::{Arc, Mutex};

use chase_sets_discovery_item_page::{ItemPageRead, ItemPageSelect};
use chase_sets_discovery_item_page_http::detached_app;
use corten::http::{Body, Request, Response, StatusCode, header};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

const LOOKUP: &str = include_str!("../../src/item_page.sql");
const MISSING_KEY: &str = "discovery.features.itemDetail.api.route.item.not.found";

#[derive(Clone, Default)]
struct Fixture(Arc<Mutex<Vec<String>>>);

impl ItemPageRead for Fixture {
    type Error = &'static str;

    async fn rows(&self, select: ItemPageSelect<'_>) -> Result<Vec<Value>, Self::Error> {
        let [key] = select.params();
        self.0.lock().unwrap().push(key.to_owned());
        if select.sql() != LOOKUP {
            assert_eq!(key, "cat_current");
            return Ok(vec![]);
        }
        match key {
            "offline" => Err("fixture private diagnostics"),
            "bad-row" => Ok(vec![json!({})]),
            "canonical" => Ok(vec![base_row()]),
            _ => Ok(vec![]),
        }
    }
}

fn base_row() -> Value {
    json!({
        "catalog_item_id":"cat_current",
        "slug":"canonical",
        "language_code":"en",
        "title_i18n":{},
        "title":"Fixture item",
        "subtitle_i18n":null,
        "subtitle":null,
        "display_badges":[],
        "description_i18n":{},
        "description":"",
        "blueprint_id":null,
        "blueprint":null,
        "status":"published",
        "field_values":[],
        "categories":[{"categoryId":"cat_games"}],
        "tags":[],
        "image_urls":[],
        "product_asset_sets":[],
        "image_fallback":null,
        "product_schema":{},
        "updated_at":"2026-12-03 12:00:00+00"
    })
}

async fn send(read: Fixture, method: &str, tail: &str) -> Response {
    detached_app(read, str::cmp, |key| {
        assert_eq!(key, MISSING_KEY);
        "Localized missing item.".to_owned()
    })
    .router()
    .oneshot(
        Request::builder()
            .method(method)
            .uri(format!("/api/marketplace/items/{tail}"))
            .body(Body::empty())
            .unwrap(),
    )
    .await
    .unwrap()
}

async fn json_bytes(response: Response) -> Vec<u8> {
    assert_eq!(response.headers()[header::CONTENT_TYPE], "application/json");
    assert!(!response.headers().contains_key(header::SET_COOKIE));
    if let Some(cache) = response.headers().get(header::CACHE_CONTROL) {
        let cache = cache.to_str().unwrap();
        assert!(
            !cache
                .split(',')
                .map(str::trim)
                .any(|directive| { directive == "public" || directive.starts_with("s-maxage=") })
        );
    }
    response
        .into_body()
        .collect()
        .await
        .unwrap()
        .to_bytes()
        .to_vec()
}

#[tokio::test]
async fn get_projects_the_public_body_using_only_the_canonical_id_after_lookup() {
    let read = Fixture::default();
    let response = send(read.clone(), "GET", "canonical?limit=1").await;
    assert_eq!(response.status(), StatusCode::OK);
    let body: Value = serde_json::from_slice(&json_bytes(response).await).unwrap();
    assert_eq!(body["catalog_item_id"], "cat_current");
    assert_eq!(body["market_listings"], json!([]));
    assert_eq!(
        body["categories"],
        json!([{"categoryId":"cat_games","slug":"cat_games","name":"cat_games"}])
    );
    let calls = read.0.lock().unwrap();
    assert_eq!(calls.first().map(String::as_str), Some("canonical"));
    assert_eq!(calls.len(), 8);
    assert!(calls[1..].iter().all(|id| id == "cat_current"));
}

#[tokio::test]
async fn misses_decode_the_reference_once_and_return_the_localized_404() {
    let read = Fixture::default();
    let references: Vec<(String, String)> =
        serde_json::from_str(include_str!("../../../../api/item-reference-fixture.json")).unwrap();
    assert_eq!(references.len(), 16);
    for (wire, decoded) in references {
        let response = send(read.clone(), "GET", &format!("{wire}?ignored=1")).await;
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body: Value = serde_json::from_slice(&json_bytes(response).await).unwrap();
        assert_eq!(
            body,
            json!({"error":{"code":"not_found","message":"Localized missing item."}})
        );
        assert_eq!(*read.0.lock().unwrap(), [decoded], "{wire}");
        read.0.lock().unwrap().clear();
    }
}

#[tokio::test]
async fn head_is_bodyless_and_read_errors_do_not_become_a_miss() {
    let read = Fixture::default();
    for (key, expected) in [
        ("canonical", StatusCode::OK),
        ("missing", StatusCode::NOT_FOUND),
        ("offline", StatusCode::INTERNAL_SERVER_ERROR),
    ] {
        let response = send(read.clone(), "HEAD", key).await;
        assert_eq!(response.status(), expected);
        assert!(json_bytes(response).await.is_empty());
    }
    for key in ["offline", "bad-row"] {
        let response = send(read.clone(), "GET", key).await;
        assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body: Value = serde_json::from_slice(&json_bytes(response).await).unwrap();
        assert_eq!(
            body,
            json!({"error":{"code":"internal_error","message":"Internal server error."}})
        );
    }
}

#[tokio::test]
async fn unsupported_methods_and_unmounted_siblings_do_not_read() {
    let read = Fixture::default();
    assert!(
        !send(read.clone(), "POST", "canonical")
            .await
            .status()
            .is_success()
    );
    assert_eq!(
        send(read.clone(), "GET", "canonical/seller-overlay")
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    assert!(read.0.lock().unwrap().is_empty());
}
