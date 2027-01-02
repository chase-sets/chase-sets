use super::*;
use chase_sets_discovery_set_browse::{
    GridResult, Picture, PrintingCount, ReferenceBatch, ReferenceRecord, SectionRow, SetGrid, SetLookup,
    SetPrintings, SetRecord, SetSections,
};
use corten::http::{Body, Request, Response, header};
use http_body_util::BodyExt;
use serde_json::json;
use std::sync::Mutex;
use tower::ServiceExt;

#[derive(Clone, Copy)]
enum Outcome {
    Found,
    Missing,
    Inactive,
    Failed,
}

struct Fixture {
    calls: Arc<Mutex<Vec<String>>>,
    outcome: Outcome,
}

impl Fixture {
    fn record(&self, call: impl Into<String>) {
        self.calls.lock().unwrap().push(call.into());
    }
}

impl SetBrowseReads for Fixture {
    type Item = Value;
    type Error = &'static str;

    async fn lookup_set(&mut self, read: SetLookup<'_>) -> Result<Option<SetRecord>, Self::Error> {
        self.record(read.slug);
        match self.outcome {
            Outcome::Missing => Ok(None),
            Outcome::Failed => Err("synthetic upstream detail"),
            Outcome::Found | Outcome::Inactive => Ok(Some(SetRecord {
                reference_record_id: "ref_1".into(),
                type_key: "expansion".into(),
                key: "surging-sparks".into(),
                slug: "surging-sparks".into(),
                name: "Surging Sparks".into(),
                attributes: json!({"release-date": "2024-11-08"}),
                logo: None,
                symbol: Some(Picture {
                    url: "https://assets.test/symbol.webp".into(),
                    width: 256,
                    height: 240,
                }),
                status: if matches!(self.outcome, Outcome::Inactive) {
                    "inactive".into()
                } else {
                    "active".into()
                },
                updated_at: "2026-07-01T00:00:00.000Z".into(),
            })),
        }
    }

    async fn reference_batch(
        &mut self,
        read: ReferenceBatch<'_>,
    ) -> Result<Vec<ReferenceRecord>, Self::Error> {
        assert_eq!(read.ids, ["ref_1"]);
        self.record("reference_batch");
        Ok(vec![])
    }

    async fn set_printings(
        &mut self,
        _: SetPrintings<'_>,
    ) -> Result<Vec<PrintingCount>, Self::Error> {
        self.record("set_printings");
        let first = PrintingCount {
            value: "first".into(),
            label: "1st Edition".into(),
            items: 3,
        };
        Ok(vec![first])
    }

    async fn set_sections(&mut self, _: SetSections<'_>) -> Result<Vec<SectionRow>, Self::Error> {
        self.record("set_sections");
        Ok(vec![])
    }

    async fn search_grid(&mut self, read: SetGrid<'_>) -> Result<GridResult<Value>, Self::Error> {
        assert_eq!(read.reference_id, "ref_1");
        assert_eq!(read.status, "active");
        assert_eq!(read.limit, 60);
        self.record("search_grid");
        Ok(GridResult {
            total: Some(3),
            items: vec![],
        })
    }
}

async fn send(outcome: Outcome, method: &str, path: &str) -> (Response, Vec<String>) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let observed = calls.clone();
    let response = set_browse_app(move || Fixture {
        calls: calls.clone(),
        outcome,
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
    .unwrap();
    let calls = Arc::try_unwrap(observed).unwrap().into_inner().unwrap();
    (response, calls)
}

async fn body(response: Response) -> Value {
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
async fn an_alias_returns_the_canonical_page_without_a_redirect_or_count_coercion() {
    let (response, calls) = send(Outcome::Found, "GET", "/api/marketplace/sets/renamed-set").await;
    assert_eq!(
        calls,
        [
            "renamed-set",
            "set_printings",
            "reference_batch",
            "set_sections",
            "search_grid"
        ]
    );
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        body(response).await,
        json!({
            "reference_record_id": "ref_1", "type_key": "expansion", "key": "surging-sparks",
            "slug": "surging-sparks", "name": "Surging Sparks", "code": null, "game": null,
            "logo": null, "symbol": {"url": "https://assets.test/symbol.webp", "width": 256, "height": 240},
            "release_date": "2024-11-08", "status": "active", "item_count": 3,
            "reference_card_count": null, "edition": null, "release": null, "sections": [], "items": [],
            "editions": [{"key": "1st-edition", "name": "1st Edition", "item_count": 3,
                "field_id": "fld_seed_card_variant", "field_values": ["first"]}], "updated_at": "2026-07-01T00:00:00.000Z"
        })
    );
}

#[tokio::test]
async fn an_edition_is_asked_for_in_the_query() {
    let path = "/api/marketplace/sets/surging-sparks?a=b&edition=";
    for (edition, status) in [
        ("1st%2Dedition", StatusCode::OK),
        ("", StatusCode::OK),
        ("&edition=unlimited", StatusCode::OK),
        ("unlimited", StatusCode::NOT_FOUND),
    ] {
        let (response, _) = send(Outcome::Found, "GET", &format!("{path}{edition}")).await;
        assert_eq!(response.status(), status, "{edition}");
        if status == StatusCode::OK {
            let told = body(response).await["edition"]["key"].clone();
            let asked = edition.starts_with('1').then_some("1st-edition");
            assert_eq!(told, json!(asked));
        }
    }
}

#[test]
fn the_edition_is_the_first_one_named() {
    for (query, told) in [
        ("%65dition=shadowless&edition=unlimited", Some("shadowless")),
        ("edition&edition=unlimited", None),
        ("editions=unlimited", None),
        ("", None),
    ] {
        assert_eq!(edition(query).as_deref(), told, "{query}");
    }
}

#[tokio::test]
async fn percent_escapes_are_decoded_once_within_the_matched_path_segment() {
    for (path, slug) in [
        ("%73et+name", "set+name"),
        ("one%2Ftwo", "one/two"),
        ("one%252Ftwo", "one%2Ftwo"),
        ("%C3%A9", "é"),
        ("%E0%A4-%61", "%E0%A4-a"),
    ] {
        let (response, calls) = send(
            Outcome::Missing,
            "GET",
            &format!("/api/marketplace/sets/{path}?slug=ignored"),
        )
        .await;
        assert_eq!(calls, [slug]);
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            body(response).await,
            json!({"error": {"code": "not_found", "message": "Set not found."}})
        );
    }
}

#[tokio::test]
async fn inactive_sets_do_not_read_the_graph_or_grid_and_errors_do_not_leak() {
    let path = "/api/marketplace/sets/unknown";
    let (response, calls) = send(Outcome::Inactive, "GET", path).await;
    assert_eq!(calls, ["unknown"]);
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        body(response).await,
        json!({"error": {"code": "not_found", "message": "Set not found."}})
    );

    let (response, calls) = send(Outcome::Failed, "GET", path).await;
    assert_eq!(calls, ["unknown"]);
    assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(
        body(response).await,
        json!({"error": {"code": "internal_error", "message": "Internal server error."}})
    );
}

#[tokio::test]
async fn head_is_bodyless_and_a_write_or_neighbor_does_not_reach_the_reader() {
    let path = "/api/marketplace/sets/example";
    let (response, calls) = send(Outcome::Found, "HEAD", path).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        calls,
        [
            "example",
            "set_printings",
            "reference_batch",
            "set_sections",
            "search_grid"
        ]
    );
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
        ("POST", path),
        ("GET", "/api/marketplace/sets/example/extra"),
        ("GET", "/api/marketplace/sets"),
    ] {
        let (response, calls) = send(Outcome::Found, method, path).await;
        assert!(!response.status().is_success(), "{method} {path}");
        assert!(calls.is_empty(), "{method} {path}");
    }
}
