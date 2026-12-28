use std::sync::{Arc, Mutex};

use chase_sets_discovery_item_page::{ItemPageRead, ItemPageSelect};
use chase_sets_discovery_similar_items::{ReadError, Select, SimilarRead};
use chase_sets_discovery_similar_items_http::{detached_app, mount_similar_items};
use corten::http::{Body, Request, StatusCode, header};
use corten::prelude::get;
use corten::{App, Json, Route, Router, Routes};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

const PUBLIC: &str = "public, max-age=60, stale-while-revalidate=300";
const PRIVATE: &str = "private, no-cache";

#[derive(Clone, Default)]
struct Fixture(Arc<Mutex<Vec<String>>>);

impl SimilarRead for Fixture {
    async fn rows(&self, select: Select<'_>) -> Result<Vec<Value>, ReadError> {
        let mut calls = self.0.lock().unwrap();
        match select {
            Select::Source(key) => {
                calls.push(format!("source:{key}"));
                match key {
                    "missing" => Ok(vec![]),
                    "bad" => Err(ReadError::Invalid),
                    "source-error" => Err(ReadError::Query),
                    "row" => Ok(vec![json!({"private": "do not disclose"})]),
                    "peer-error" => Ok(vec![json!({
                        "catalog_item_id":"failing-peer-read", "category_slugs":["games"], "search_embedding":"[1]"
                    })]),
                    _ => Ok(vec![json!({
                        "catalog_item_id":"source", "category_slugs":["games"], "search_embedding":"[1]"
                    })]),
                }
            }
            Select::Semantic {
                id: "failing-peer-read",
                ..
            }
            | Select::Category {
                id: "failing-peer-read",
                ..
            } => Err(ReadError::Query),
            Select::Semantic { candidates, .. } => {
                calls.push(format!("semantic:{candidates}"));
                Ok(vec![])
            }
            Select::Category { id, limit, .. } => {
                assert_eq!(id, "source");
                calls.push(format!("category:{limit}"));
                Ok(vec![
                    json!({"catalog_item_id":"peer","slug":"peer","title":"Peer","card_variant":"Foil"}),
                ])
            }
        }
    }
}

impl ItemPageRead for Fixture {
    type Error = ();

    async fn rows(&self, select: ItemPageSelect<'_>) -> Result<Vec<Value>, Self::Error> {
        let [id] = select.params();
        self.0.lock().unwrap().push(format!("item:{id}"));
        Ok(vec![])
    }
}

async fn send(
    app: &Router,
    method: &str,
    tail: &str,
    cookie: bool,
) -> (StatusCode, String, Vec<u8>) {
    let mut req = Request::builder()
        .method(method)
        .uri(format!("/api/marketplace/items/{tail}"));
    if cookie {
        req = req.header(header::COOKIE, "fixture=1");
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let cache = res.headers()[header::CACHE_CONTROL]
        .to_str()
        .unwrap()
        .to_owned();
    if method != "POST" {
        assert_eq!(res.headers()[header::CONTENT_TYPE], "application/json");
    }
    assert!(!res.headers().contains_key(header::SET_COOKIE));
    (
        status,
        cache,
        res.into_body().collect().await.unwrap().to_bytes().to_vec(),
    )
}

fn expected() -> Value {
    json!({"items":[{
        "catalog_item_id":"peer","slug":"peer","title":"Peer","subtitle":null,"card_variant":"Foil",
        "image_urls":[],"product_asset_sets":[],"image_fallback":null
    }],"count":1,"mode":"category"})
}

#[tokio::test]
async fn get_passes_the_incumbent_limit_and_host_setting_to_the_read() {
    for (query, limit) in [
        ("?limit=2junk", 2),
        ("?limit=0x11", 1),
        ("", 8),
        ("?limit=abc", 8),
        ("?limit=100", 8),
        ("?limit=+%2B3.9", 3),
        ("?l%69mit=4", 4),
        ("?l%69mit=4&limit=2&limit=7", 4),
        ("?limit&limit=3", 8),
        ("?limit=%32%FF", 8),
    ] {
        let read = Fixture::default();
        let app = detached_app(read.clone(), str::cmp, true).router();
        let (status, cache, bytes) =
            send(&app, "GET", &format!("slug/similar{query}"), false).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(cache, PUBLIC);
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected());
        assert_eq!(
            *read.0.lock().unwrap(),
            [
                "source:slug".to_owned(),
                format!("semantic:{}", limit * 4),
                format!("category:{limit}")
            ],
            "{query}"
        );
    }
}

#[tokio::test]
async fn miss_and_read_errors_are_private_and_head_preserves_status_without_content() {
    for (id, status, body) in [
        ("exists", StatusCode::OK, expected()),
        (
            "missing",
            StatusCode::NOT_FOUND,
            json!({"error":{"code":"not_found","message":"Item not found."}}),
        ),
        (
            "bad",
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":{"code":"internal_error","message":"Internal server error."}}),
        ),
        (
            "row",
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({"error":{"code":"internal_error","message":"Internal server error."}}),
        ),
    ] {
        for method in ["GET", "HEAD"] {
            let read = Fixture::default();
            let app = detached_app(read.clone(), str::cmp, false).router();
            let (st, cache, bytes) = send(&app, method, &format!("{id}/similar"), false).await;
            assert_eq!(st, status);
            assert_eq!(cache, if st.is_success() { PUBLIC } else { PRIVATE });
            assert_eq!(read.0.lock().unwrap()[0], format!("source:{id}"));
            if method == "HEAD" {
                assert!(bytes.is_empty());
            } else {
                assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), body);
            }
        }
    }
}

#[tokio::test]
async fn credentials_keep_success_private_and_post_does_not_read() {
    let read = Fixture::default();
    let app = detached_app(read.clone(), str::cmp, false).router();
    let (status, cache, _) = send(&app, "GET", "slug/similar", true).await;
    assert_eq!((status, cache.as_str()), (StatusCode::OK, PRIVATE));
    read.0.lock().unwrap().clear();
    assert_eq!(
        send(&app, "POST", "slug/similar", false).await.0,
        StatusCode::NOT_IMPLEMENTED
    );
    assert!(read.0.lock().unwrap().is_empty());
}

#[derive(Route)]
#[route("/api/marketplace")]
struct Marketplace;

#[derive(Route)]
#[route("/api/marketplace/items/suggest")]
struct Suggest;

#[tokio::test]
async fn literal_suggest_item_page_and_nested_similar_coexist() {
    let read = Fixture::default();
    let app = App::new(Routes::new())
        .api::<Marketplace>(|api| {
            let api = api.route::<Suggest>(get(|| async { Json("suggest") }));
            let api = chase_sets_discovery_item_page_http::item_page_routes(
                api,
                read.clone(),
                str::cmp,
                |_| "page miss".into(),
            );
            mount_similar_items(api, read.clone(), str::cmp, false)
        })
        .router();
    let (_, _, bytes) = send(&app, "GET", "suggest?q=one", false).await;
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), "suggest");
    assert!(read.0.lock().unwrap().is_empty());
    let (status, _, bytes) = send(&app, "GET", "a%2Fb?q=two", false).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["error"]["message"],
        "page miss"
    );
    let (status, _, bytes) = send(&app, "GET", "a%2Fb/similar?limit=2", false).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap(), expected());
    assert_eq!(
        *read.0.lock().unwrap(),
        ["item:a/b", "source:a/b", "category:2"]
    );
}

#[tokio::test]
async fn query_failures_at_any_stage_are_not_cached_or_reported_as_misses() {
    for (key, semantic) in [
        ("source-error", false),
        ("peer-error", true),
        ("peer-error", false),
    ] {
        let app = detached_app(Fixture::default(), str::cmp, semantic).router();
        let (status, cache, bytes) = send(&app, "GET", &format!("{key}/similar"), false).await;
        assert_eq!(
            (status, cache.as_str()),
            (StatusCode::INTERNAL_SERVER_ERROR, PRIVATE)
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&bytes).unwrap(),
            json!({"error":{"code":"internal_error","message":"Internal server error."}})
        );
    }
}

#[tokio::test]
async fn nested_route_decodes_the_incumbent_reference_corpus() {
    let references: Vec<(String, String)> = serde_json::from_str(include_str!(
        "../../../../../item-detail/api/item-reference-fixture.json"
    ))
    .unwrap();
    for (wire, decoded) in references {
        let read = Fixture::default();
        let app = detached_app(read.clone(), str::cmp, false).router();
        let (status, _, _) = send(&app, "GET", &format!("{wire}/similar?limit=1"), false).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(read.0.lock().unwrap()[0], format!("source:{decoded}"));
    }
}
