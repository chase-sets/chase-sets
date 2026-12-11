use std::{
    future::poll_fn,
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use serde_json::{from_str, json, value::to_raw_value};

use super::*;

const NOW: &str = "2026-06-25T12:00:00.000Z";

#[derive(Default)]
struct Fixture {
    calls: Mutex<Vec<&'static str>>,
    window: Option<Value>,
    no_snapshot: bool,
    fail: Option<&'static str>,
    require_parallel_reads: bool,
}

impl Fixture {
    fn record(&self, call: &'static str) -> Result<(), &'static str> {
        self.calls.lock().unwrap().push(call);
        if self.fail == Some(call) {
            Err(call)
        } else {
            Ok(())
        }
    }

    fn jobs(&self, scope: &JobScope) -> Vec<StoredJob> {
        assert_eq!(
            scope.bindings(),
            ("fixture-tenant", "fixture-account", "fixture-user")
        );
        let foreign = |owner| StoredJob {
            owner: Some(owner),
            // This would fail decoding if an unowned payload reached the projector.
            job: to_raw_value(&Value::Null).unwrap(),
        };
        vec![
            foreign(JobScope {
                tenant: "foreign-tenant".into(),
                ..scope.clone()
            }),
            foreign(JobScope {
                account: "foreign-account".into(),
                ..scope.clone()
            }),
            foreign(JobScope {
                actor: "foreign-user".into(),
                ..scope.clone()
            }),
            StoredJob {
                owner: None,
                job: to_raw_value(&Value::Null).unwrap(),
            },
            StoredJob {
                owner: Some(scope.clone()),
                job: to_raw_value(&json!({
                    "jobId": "owned-job",
                    "action": "import",
                    "scope": { "provider": "scrydex" },
                    "status": "queued",
                    "operatorStatus": "queued",
                    "progress": { "phase": "queued", "completed": 0, "total": 1 },
                    "createdAt": NOW,
                }))
                .unwrap(),
            },
        ]
    }
}

impl Sources for Fixture {
    type Error = &'static str;

    async fn provider_send_window(&self) -> Result<Option<Box<RawValue>>, Self::Error> {
        self.record("window")?;
        Ok(self
            .window
            .as_ref()
            .map(|value| to_raw_value(value).unwrap()))
    }

    async fn readiness(&self) -> Result<Box<RawValue>, Self::Error> {
        self.record("readiness")?;
        if self.require_parallel_reads {
            poll_fn(|cx| {
                let calls = self.calls.lock().unwrap();
                if ["profiles", "recent", "active"]
                    .iter()
                    .all(|call| calls.contains(call))
                {
                    Poll::Ready(())
                } else {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                }
            })
            .await;
        }
        Ok(to_raw_value(&json!({
            "generatedAt": NOW,
            "rolloutControls": { "generatedAt": NOW, "controls": [] },
            "units": [], "providerUsage": [],
        }))
        .unwrap())
    }

    async fn profile_reviews(&self) -> Result<Vec<ProfileReview>, Self::Error> {
        self.record("profiles")?;
        Ok(Vec::new())
    }

    async fn recent_jobs(&self, scope: &JobScope) -> Result<Vec<StoredJob>, Self::Error> {
        self.record("recent")?;
        Ok(self.jobs(scope))
    }

    async fn active_snapshot(
        &self,
        scope: &JobScope,
    ) -> Result<Option<ActiveSnapshot>, Self::Error> {
        self.record("active")?;
        Ok((!self.no_snapshot).then(|| ActiveSnapshot {
            jobs: self.jobs(scope),
            completeness: Completeness::Complete,
        }))
    }

    async fn legacy_active_jobs(&self, scope: &JobScope) -> Result<Vec<StoredJob>, Self::Error> {
        self.record("legacy")?;
        Ok(self.jobs(scope))
    }

    async fn count_spend(&self) -> Result<Option<Vec<Value>>, Self::Error> {
        self.record("spend")?;
        Ok(None)
    }
}

fn read_scope() -> JobScope {
    JobScope::from_admitted_context(
        "fixture-tenant".into(),
        "fixture-account".into(),
        "fixture-user".into(),
    )
}

fn authenticated(scope: Option<&JobScope>) -> Authenticated<'_> {
    Authenticated {
        permissions: &["catalog.view"],
        job_scope: scope,
    }
}

fn copy() -> CopyTemplates {
    CopyTemplates {
        job_summary: "{action} job {jobId} is {operatorStatus} ({completed}/{total}).".into(),
        profile_audit: ProfileTemplates {
            created: String::new(),
            edited: String::new(),
            lifecycle: String::new(),
        },
    }
}

fn run<T>(future: impl Future<Output = T>) -> T {
    let mut future = pin!(future);
    let mut context = Context::from_waker(Waker::noop());
    for _ in 0..3 {
        if let Poll::Ready(result) = future.as_mut().poll(&mut context) {
            return result;
        }
    }
    panic!("fixture did not complete within its planned polls");
}

fn body(reply: &Reply) -> Value {
    from_str(&reply.json).unwrap()
}

#[test]
fn rejects_missing_actor_or_missing_view_permission_before_every_read() {
    let f = Fixture::default();
    for (actor, status, code, message) in [
        (
            None,
            401,
            "authentication_required",
            "Authentication required.",
        ),
        (
            Some(Authenticated {
                permissions: &["catalog.manage"],
                job_scope: None,
            }),
            403,
            "authorization_forbidden",
            "Forbidden.",
        ),
    ] {
        let reply = run(get(&f, actor, Query::default(), copy(), || {
            panic!("must not read clock")
        }))
        .unwrap();
        assert_eq!(reply.status, status);
        assert_eq!(
            body(&reply),
            json!({"error":{"code":code,"message":message}})
        );
    }
    assert!(f.calls.lock().unwrap().is_empty());
}

#[test]
fn exact_window_only_query_returns_native_200_or_503_without_overview_reads() {
    for (window, expected, status) in [
        (None, json!({"state":"unavailable"}), 503),
        (
            Some(json!({"state":"unavailable","refusal":"authority-unavailable"})),
            json!({"state":"unavailable","refusal":"authority-unavailable"}),
            503,
        ),
        (
            Some(json!({"state":"disabled"})),
            json!({"state":"disabled"}),
            200,
        ),
    ] {
        let f = Fixture {
            window,
            ..Fixture::default()
        };
        let reply = run(get(
            &f,
            Some(authenticated(None)),
            Query {
                audience: Some("daily"),
                provider_send_window: Some("true"),
            },
            copy(),
            || panic!("must not read clock"),
        ))
        .unwrap();
        assert_eq!(reply.status, status);
        assert_eq!(body(&reply), json!({"providerSendWindow":expected}));
        assert_eq!(*f.calls.lock().unwrap(), ["window"]);
    }
}

#[test]
fn starts_primary_reads_together_and_only_projects_exact_context_jobs() {
    let f = Fixture {
        require_parallel_reads: true,
        ..Fixture::default()
    };
    let scope = read_scope();
    let reply = run(get(
        &f,
        Some(authenticated(Some(&scope))),
        Query {
            audience: Some("Daily"),
            provider_send_window: Some("TRUE"),
        },
        copy(),
        || {
            assert_eq!(f.calls.lock().unwrap().last(), Some(&"spend"));
            NOW.into()
        },
    ))
    .unwrap();
    assert_eq!(reply.status, 200);
    let body = body(&reply);
    assert_eq!(body["auditLifecycle"]["projectionStatus"], "partial");
    assert_eq!(
        body["auditLifecycle"]["entries"].as_array().unwrap().len(),
        1
    );
    assert_eq!(
        body["auditLifecycle"]["entries"][0]["relatedJobId"],
        "owned-job"
    );
    assert_eq!(body["activeJobs"]["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["activeJobs"]["items"][0]["jobId"], "owned-job");
    assert_eq!(body["activeJobs"]["completeness"], "complete");
    assert_eq!(
        *f.calls.lock().unwrap(),
        [
            "window",
            "readiness",
            "profiles",
            "recent",
            "active",
            "spend"
        ]
    );
}

#[test]
fn unavailable_snapshot_alone_uses_incomplete_fallback_and_daily_projection() {
    let f = Fixture {
        no_snapshot: true,
        ..Fixture::default()
    };
    let scope = read_scope();
    let reply = run(get(
        &f,
        Some(authenticated(Some(&scope))),
        Query {
            audience: Some("daily"),
            provider_send_window: None,
        },
        copy(),
        || NOW.into(),
    ))
    .unwrap();
    let body = body(&reply);
    assert_eq!(body["activeJobs"]["completeness"], "incomplete");
    assert_eq!(body["activeJobs"]["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["auditLifecycle"]["projectionStatus"], "unavailable");
    assert_eq!(body["auditLifecycle"]["entries"], json!([]));
    assert_eq!(
        *f.calls.lock().unwrap(),
        [
            "window",
            "readiness",
            "profiles",
            "recent",
            "active",
            "legacy",
            "spend"
        ]
    );
}

#[test]
fn absent_scope_never_reads_jobs_and_failed_sources_do_not_read_spend_or_fallback() {
    let f = Fixture::default();
    let reply = run(get(
        &f,
        Some(authenticated(None)),
        Query::default(),
        copy(),
        || NOW.into(),
    ))
    .unwrap();
    assert_eq!(
        body(&reply)["activeJobs"],
        json!({"items":[],"completeness":"complete"})
    );
    assert_eq!(
        *f.calls.lock().unwrap(),
        ["window", "readiness", "profiles", "spend"]
    );

    for failed in ["window", "readiness", "profiles", "recent", "active"] {
        let f = Fixture {
            fail: Some(failed),
            ..Fixture::default()
        };
        let scope = read_scope();
        let result = run(get(
            &f,
            Some(authenticated(Some(&scope))),
            Query::default(),
            copy(),
            || panic!("must not read clock"),
        ));
        assert!(matches!(result, Err(ReadError::Source(source)) if source == failed));
        assert!(!f.calls.lock().unwrap().contains(&"legacy"));
        assert!(!f.calls.lock().unwrap().contains(&"spend"));
    }
}
