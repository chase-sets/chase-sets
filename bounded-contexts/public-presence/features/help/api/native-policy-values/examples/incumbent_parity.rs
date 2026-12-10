use chase_sets_public_policy_values::{
    CommercialTermsPolicy, FreshPolicyWindow, OwnedPolicyWindows, OwnerReadError,
    PlatformOperationsPolicy, SettlementPolicy, app,
};
use corten::http::{Body, Request, header};
use http_body_util::BodyExt;
use serde_json::Value;
use std::{
    io::stdin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
};
use tower::ServiceExt;

struct Fixture {
    snapshots: Value,
    calls: Mutex<Vec<&'static str>>,
    at: String,
    invalid_owner: Option<String>,
}

impl Fixture {
    fn load(&self, key: &'static str, at: &str) -> Result<FreshPolicyWindow, OwnerReadError> {
        assert_eq!(self.at, at, "{key}");
        self.calls.lock().unwrap().push(key);
        if self.invalid_owner.as_deref() == Some(key) {
            return Err(OwnerReadError::ValidationFailed(
                "Extended clearance days must be at least the base clearance days.".into(),
            ));
        }
        Ok(FreshPolicyWindow {
            resolved_at: at.into(),
            snapshot: self
                .snapshots
                .get(key)
                .ok_or(OwnerReadError::Unavailable)?
                .clone(),
        })
    }
}

impl OwnedPolicyWindows<CommercialTermsPolicy> for Fixture {
    async fn fresh_window(
        &self,
        key: CommercialTermsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        self.load(key.key(), at)
    }
}

impl OwnedPolicyWindows<SettlementPolicy> for Fixture {
    async fn fresh_window(
        &self,
        key: SettlementPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        self.load(key.key(), at)
    }
}

impl OwnedPolicyWindows<PlatformOperationsPolicy> for Fixture {
    async fn fresh_window(
        &self,
        key: PlatformOperationsPolicy,
        at: &str,
    ) -> Result<FreshPolicyWindow, OwnerReadError> {
        self.load(key.key(), at)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let fixture: Value =
        serde_json::from_reader(stdin().lock()).expect("mounted incumbent fixture");
    let at = fixture["at"].as_str().expect("fixed server time");
    let path = fixture["path"].as_str().expect("exact mounted path");
    let cases = fixture["cases"].as_array().expect("incumbent cases");
    let mut green = 0;
    let mut errors = (0, 0);
    for case in cases {
        let name = case["name"].as_str().expect("case name");
        let owners = Arc::new(Fixture {
            snapshots: case["snapshots"].clone(),
            calls: Mutex::default(),
            at: at.into(),
            invalid_owner: case["invalidOwner"].as_str().map(str::to_owned),
        });
        let clocks = Arc::new(AtomicUsize::new(0));
        let clock = {
            let (clocks, at) = (clocks.clone(), at.to_owned());
            move || {
                clocks.fetch_add(1, Ordering::Relaxed);
                at.clone()
            }
        };
        let router = app(owners.clone(), owners.clone(), owners.clone(), clock).router();
        let status = case["status"].as_u64().expect("incumbent status");
        for method in ["GET", "HEAD"] {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .body(Body::empty())
                .unwrap();
            let response = router.clone().oneshot(request).await.unwrap();
            assert_eq!(
                u64::from(response.status().as_u16()),
                status,
                "{method} {name}"
            );
            let expected_cache = if status == 200 {
                case["cacheControl"].as_str()
            } else {
                // Corten's default adds a private, non-reusable cache policy
                // where the incumbent error handler sends no cache header.
                assert!(case["cacheControl"].is_null(), "{method} {name}");
                Some("private, no-cache")
            };
            for (header, expected) in [
                (header::CONTENT_TYPE, case["contentType"].as_str()),
                (header::CACHE_CONTROL, expected_cache),
            ] {
                assert_eq!(
                    response
                        .headers()
                        .get(&header)
                        .map(|value| value.to_str().unwrap()),
                    expected,
                    "{method} {name} {header}"
                );
            }
            let body = response.into_body().collect().await.unwrap().to_bytes();
            if method == "HEAD" {
                assert!(body.is_empty(), "{name}: HEAD must be bodyless");
            } else {
                assert_eq!(
                    serde_json::from_slice::<Value>(&body).unwrap(),
                    case["body"],
                    "{name}"
                );
            }
        }
        assert_eq!(
            clocks.load(Ordering::Relaxed),
            2,
            "{name}: one clock sample per request"
        );
        let calls_before = owners.calls.lock().unwrap().len();
        for (method, path) in [
            ("GET", "/api/public-presence/policy-values/neighbor"),
            ("POST", "/api/public-presence/policy-values"),
        ] {
            let request = Request::builder()
                .method(method)
                .uri(path)
                .body(Body::empty())
                .unwrap();
            assert!(
                !router
                    .clone()
                    .oneshot(request)
                    .await
                    .unwrap()
                    .status()
                    .is_success()
            );
        }
        assert_eq!(
            calls_before,
            owners.calls.lock().unwrap().len(),
            "{name}: unmounted dispatch"
        );
        match status {
            200 => {
                let mut calls = owners.calls.lock().unwrap().clone();
                calls.sort_unstable();
                let snapshots = case["snapshots"].as_object().expect("owner snapshots");
                let mut expected = snapshots.keys().map(String::as_str).collect::<Vec<_>>();
                expected.extend(snapshots.keys().map(String::as_str));
                expected.sort_unstable();
                assert_eq!(calls, expected, "{name}: owner reads");
                green += 1;
            }
            400 => errors.0 += 1,
            500 => errors.1 += 1,
            _ => panic!("unexpected incumbent status: {name}"),
        }
    }
    assert_eq!((green, errors), (2, (1, 3)), "incomplete mounted fixture");
    println!(
        "Mounted Corten/Hono parity: 2 success, 1 validation failure, and 3 internal failure cases; GET and bodyless HEAD."
    );
}
