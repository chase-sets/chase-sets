use super::*;
use corten::http::{Body, Request, Response, header};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Mutex;
use tower::ServiceExt;

const ROOT: &str = "/api/marketplace/categories";

#[derive(Deserialize)]
struct Fixture {
    winner: Value,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    path: String,
    slug: String,
    item_count: Option<i32>,
}

struct Reader {
    result: Mutex<Option<Result<Option<CategoryListRow>, CategoryDetailReadFailed>>>,
    calls: Arc<Mutex<Vec<String>>>,
}

impl CategoryDetailReader for Reader {
    async fn read(&self, slug: &str) -> Result<Option<CategoryListRow>, CategoryDetailReadFailed> {
        self.calls.lock().unwrap().push(slug.to_owned());
        self.result.lock().unwrap().take().expect("one detail read")
    }
}

async fn send(reader: Reader, method: &str, path: &str) -> Response {
    let calls = reader.calls;
    let result = Arc::new(reader.result);
    corten::App::new(corten::Routes::new())
        .api::<CategoryList>(|api| {
            mount_detail(api, move || Reader {
                calls: calls.clone(),
                result: Mutex::new(result.lock().unwrap().take()),
            })
        })
        .router()
        .oneshot(
            Request::builder()
                .method(method)
                .uri(path)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn json_body(response: Response) -> Value {
    assert!(
        response.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    assert!(!response.headers().contains_key(header::LOCATION));
    serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
}

#[tokio::test]
async fn matches_the_shared_hono_detail_path_and_visibility_cases() {
    let Fixture { winner, cases } =
        serde_json::from_str(include_str!("../../fixtures/detail-paths.json")).unwrap();
    assert_eq!(cases.len(), 9);
    for case in cases {
        let row = case.item_count.map(|count| {
            let mut row = winner.clone();
            row["item_count"] = json!(count);
            row
        });
        let expected = row
            .as_ref()
            .filter(|_| case.item_count.unwrap_or_default() > 0);
        let calls = Arc::new(Mutex::new(Vec::new()));
        let reader = Reader {
            result: Mutex::new(Some(Ok(row
                .as_ref()
                .map(|row| serde_json::from_value(row.clone()).unwrap())))),
            calls: calls.clone(),
        };
        let response = send(reader, "GET", &format!("{ROOT}/{}", case.path)).await;
        assert_eq!(*calls.lock().unwrap(), [case.slug], "{}", case.path);
        if let Some(expected) = expected {
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(json_body(response).await, *expected);
        } else {
            assert_eq!(response.status(), StatusCode::NOT_FOUND);
            assert_eq!(
                json_body(response).await,
                json!({"error":{"code":"not_found","message":"Category not found."}})
            );
        }
    }
}

#[tokio::test]
async fn sanitizes_failure_strips_head_body_and_refuses_neighbors_without_reading() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let reader = || Reader {
        result: Mutex::new(Some(Err(CategoryDetailReadFailed))),
        calls: calls.clone(),
    };
    let response = send(reader(), "GET", &format!("{ROOT}/card-series")).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        json_body(response).await,
        json!({"error":{"code":"internal_error","message":"Internal server error."}})
    );
    let head = send(reader(), "HEAD", &format!("{ROOT}/card-series")).await;
    assert_eq!(head.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert!(
        head.into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );
    for (method, path) in [
        ("GET", ROOT),
        ("GET", "/api/marketplace/categories/series/detail"),
        ("POST", "/api/marketplace/categories/series"),
    ] {
        assert!(!send(reader(), method, path).await.status().is_success());
    }
    assert_eq!(*calls.lock().unwrap(), ["card-series", "card-series"]);
}
