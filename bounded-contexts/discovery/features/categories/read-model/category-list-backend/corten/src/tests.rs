use super::*;
use corten::http::{Body, Request, Response, header};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Mutex;
use tower::ServiceExt;

#[derive(Clone, Default)]
struct Reader {
    calls: Arc<Mutex<Vec<Vec<String>>>>,
    fail: bool,
}

impl CategoryListReader for Reader {
    async fn read(
        &self,
        query: CategoryListQuery<'_>,
    ) -> Result<Vec<CategoryListRow>, CategoryListReadFailed> {
        assert!(query.statement.contains("FROM discovery_categories "));
        assert_eq!(
            query.statement.contains("parent_category_id = $2"),
            query.bindings.len() == 2
        );
        self.calls.lock().unwrap().push(
            query
                .bindings
                .iter()
                .map(|value| (*value).to_owned())
                .collect(),
        );
        if self.fail {
            return Err(CategoryListReadFailed);
        }
        Ok(serde_json::from_value(json!([
            {
                "category_id": "cat-a", "key": "cards", "slug": "cards", "name": "Cards",
                "description": "", "status": "active", "parent_category_id": null,
                "parent_category": null, "display_order": 10, "item_count": 2,
                "updated_at": "2026-02-04T00:00:00.000Z"
            },
            {
                "category_id": "cat-empty", "key": "empty", "slug": "empty", "name": "Empty",
                "description": "", "status": "active", "parent_category_id": "cat-a",
                "parent_category": {"categoryId":"cat-a","name":"Cards"}, "display_order": 20,
                "item_count": 0, "updated_at": "2026-02-04T00:00:00.000Z"
            }
        ]))
        .unwrap())
    }
}

#[derive(Deserialize)]
struct QueryCase {
    query: String,
    bindings: Vec<String>,
}

async fn send(reader: Reader, method: &str, path: &str) -> Response {
    send_app(category_list_app(move || reader.clone()), method, path).await
}

async fn send_app(app: App, method: &str, path: &str) -> Response {
    app.router()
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
    serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap()
}

#[tokio::test]
async fn shared_hono_cases_bind_the_fixed_query_and_keep_the_list_wire_shape() {
    let cases: Vec<QueryCase> =
        serde_json::from_str(include_str!("../fixtures/list-queries.json")).unwrap();
    assert_eq!(cases.len(), 12);
    for case in cases {
        let reader = Reader::default();
        let calls = reader.calls.clone();
        let path = if case.query.is_empty() {
            CATEGORY_LIST_PATH.to_owned()
        } else {
            format!("{CATEGORY_LIST_PATH}?{}", case.query)
        };
        let response = send(reader, "GET", &path).await;
        assert_eq!(response.status(), StatusCode::OK, "{}", case.query);
        assert_eq!(*calls.lock().unwrap(), [case.bindings], "{}", case.query);
        assert_eq!(
            json_body(response).await,
            json!({
                "items":[{"category_id":"cat-a","key":"cards","slug":"cards","name":"Cards","description":"",
                    "status":"active","parent_category_id":null,"parent_category":null,"display_order":10,
                    "item_count":2,"updated_at":"2026-02-04T00:00:00.000Z"}],
                "total":1,"count":1
            })
        );
    }
}

#[tokio::test]
async fn head_has_no_body_and_detail_neighbors_and_writes_do_not_read() {
    let calls = Arc::new(Mutex::new(vec![]));
    let reader = || Reader {
        calls: calls.clone(),
        fail: false,
    };
    let response = send(reader(), "HEAD", CATEGORY_LIST_PATH).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(
        response
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );
    for (method, path) in [
        ("GET", "/api/marketplace/categories/cards"),
        ("GET", "/api/marketplace/items"),
        ("POST", CATEGORY_LIST_PATH),
    ] {
        assert!(!send(reader(), method, path).await.status().is_success());
    }
    assert_eq!(*calls.lock().unwrap(), [vec![String::from("active")]]);
}

#[tokio::test]
async fn reader_failure_is_sanitized_without_retry() {
    let reader = Reader {
        fail: true,
        ..Reader::default()
    };
    let calls = reader.calls.clone();
    let response = send(reader, "GET", CATEGORY_LIST_PATH).await;
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        json_body(response).await,
        json!({"error":{"code":"internal_error","message":"Internal server error."}})
    );
    assert_eq!(calls.lock().unwrap().len(), 1);
}

struct DetailProbe {
    read: Arc<Mutex<Vec<String>>>,
    fail: bool,
}

impl CategoryDetailReader for DetailProbe {
    async fn read(&self, slug: &str) -> Result<Option<CategoryListRow>, CategoryDetailReadFailed> {
        self.read.lock().unwrap().push(slug.to_owned());
        if self.fail {
            return Err(CategoryDetailReadFailed);
        }
        let data: Value =
            serde_json::from_str(include_str!("../fixtures/detail-paths.json")).unwrap();
        Ok(Some(
            serde_json::from_value(data["winner"].clone()).unwrap(),
        ))
    }
}

#[tokio::test]
async fn composed_routes_keep_reader_failures_and_dispatch_separate() {
    for list_fails in [false, true] {
        let lists = Arc::new(Mutex::new(Vec::new()));
        let details = Arc::new(Mutex::new(Vec::new()));
        let app = || {
            category_read_app(
                {
                    let lists = lists.clone();
                    move || Reader {
                        calls: lists.clone(),
                        fail: list_fails,
                    }
                },
                {
                    let details = details.clone();
                    move || DetailProbe {
                        read: details.clone(),
                        fail: !list_fails,
                    }
                },
            )
        };
        let list = send_app(
            app(),
            "GET",
            "/api/marketplace/categories?parentCategoryId=root",
        )
        .await;
        let detail = send_app(app(), "GET", "/api/marketplace/categories/old%2Dseries").await;
        if list_fails {
            assert_eq!(list.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(detail.status(), StatusCode::OK);
            assert_eq!(json_body(detail).await["category_id"], "cat-detail");
        } else {
            assert_eq!(list.status(), StatusCode::OK);
            assert_eq!(json_body(list).await["items"][0]["category_id"], "cat-a");
            assert_eq!(detail.status(), StatusCode::INTERNAL_SERVER_ERROR);
        }
        for (method, path) in [
            ("POST", CATEGORY_LIST_PATH),
            ("POST", "/api/marketplace/categories/old-series"),
            ("GET", "/api/marketplace/categories/old-series/items"),
        ] {
            assert!(!send_app(app(), method, path).await.status().is_success());
        }
        assert_eq!(
            *lists.lock().unwrap(),
            [vec![String::from("active"), String::from("root")]]
        );
        assert_eq!(*details.lock().unwrap(), ["old-series"]);
    }
}
