use std::{
    io::{self, Read},
    sync::{Arc, Mutex},
};

use catalog_control_plane_readiness::{
    activity::{
        Completeness,
        audit_lifecycle::{ProfileReview, ProfileTemplates},
    },
    overview::read::{ActiveSnapshot, CopyTemplates, JobScope, Sources, StoredJob},
};
use catalog_integration_job_corten::{ControlPlaneOverviewAccess, control_plane_overview_app};
use corten::http::{Body, Request};
use http_body_util::BodyExt;
use serde::Deserialize;
use serde_json::{Value, json, value::RawValue};
use tower::ServiceExt;

const PATH: &str = "/api/catalog/source-observations/integration-control-plane/overview";
const MAX_BYTES: u64 = 256 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    generated_at: String,
    readiness: Value,
    recent_jobs: Vec<Value>,
    active_jobs: Vec<Value>,
    profiles: Vec<Value>,
    count_spend: Vec<Value>,
    job_summary: String,
    profile_created: String,
    profile_edited: String,
    profile_lifecycle: String,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    method: String,
    query: String,
    permissions: Option<Vec<String>>,
    window: Option<Value>,
    legacy: bool,
    installed_sources: bool,
    #[serde(default)]
    scope_missing: bool,
    #[serde(default)]
    fail_readiness: bool,
}

type Calls = Arc<Mutex<Vec<&'static str>>>;

struct Fixture {
    input: Arc<Input>,
    window: Option<Value>,
    legacy: bool,
    installed_sources: bool,
    fail_readiness: bool,
    calls: Calls,
}

fn scope() -> JobScope {
    JobScope::from_admitted_context("tnt_test".into(), "acc_test".into(), "usr_test".into())
}

fn raw(value: &Value) -> Result<Box<RawValue>, &'static str> {
    RawValue::from_string(value.to_string()).map_err(|_| "invalid synthetic JSON")
}

fn scoped_jobs(rows: &[Value], requested: &JobScope) -> Result<Vec<StoredJob>, &'static str> {
    if requested != &scope() {
        return Err("wrong scoped read");
    }
    let mut jobs = rows
        .iter()
        .map(|row| {
            Ok(StoredJob {
                owner: Some(scope()),
                job: raw(row)?,
            })
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    // A foreign row cannot even be decoded, let alone reach the response.
    jobs.push(StoredJob {
        owner: Some(JobScope::from_admitted_context(
            "tnt_other".into(),
            "acc_test".into(),
            "usr_test".into(),
        )),
        job: raw(&json!({"unscopedDiagnostic": "must not escape"}))?,
    });
    Ok(jobs)
}

impl Fixture {
    fn called(&self, source: &'static str) {
        self.calls.lock().expect("test counters").push(source);
    }
}

impl Sources for Fixture {
    type Error = &'static str;

    async fn provider_send_window(&self) -> Result<Option<Box<RawValue>>, Self::Error> {
        if self.window.is_some() {
            self.called("window");
        }
        self.window.as_ref().map(raw).transpose()
    }

    async fn readiness(&self) -> Result<Box<RawValue>, Self::Error> {
        self.called("readiness");
        if self.fail_readiness {
            return Err("synthetic private source error");
        }
        raw(&self.input.readiness)
    }

    async fn profile_reviews(&self) -> Result<Vec<ProfileReview>, Self::Error> {
        if !self.installed_sources {
            return Ok(vec![]);
        }
        self.called("profiles");
        self.input
            .profiles
            .iter()
            .cloned()
            .map(|profile| {
                serde_json::from_value(profile).map_err(|_| "invalid synthetic profile review")
            })
            .collect()
    }

    async fn recent_jobs(&self, requested: &JobScope) -> Result<Vec<StoredJob>, Self::Error> {
        self.called("recent");
        scoped_jobs(&self.input.recent_jobs, requested)
    }

    async fn active_snapshot(
        &self,
        requested: &JobScope,
    ) -> Result<Option<ActiveSnapshot>, Self::Error> {
        if self.legacy {
            return Ok(None);
        }
        self.called("active");
        Ok(Some(ActiveSnapshot {
            jobs: scoped_jobs(&self.input.active_jobs, requested)?,
            completeness: Completeness::Complete,
        }))
    }

    async fn legacy_active_jobs(
        &self,
        requested: &JobScope,
    ) -> Result<Vec<StoredJob>, Self::Error> {
        self.called("legacyActive");
        scoped_jobs(&self.input.active_jobs, requested)
    }

    async fn count_spend(&self) -> Result<Option<Vec<Value>>, Self::Error> {
        if !self.installed_sources {
            return Ok(None);
        }
        self.called("spend");
        Ok(Some(self.input.count_spend.clone()))
    }
}

async fn wire(input: Arc<Input>, case: &Case) -> Result<Value, &'static str> {
    let calls = Calls::default();
    let source = Fixture {
        input: Arc::clone(&input),
        window: case.window.clone(),
        legacy: case.legacy,
        installed_sources: case.installed_sources,
        fail_readiness: case.fail_readiness,
        calls: Arc::clone(&calls),
    };
    let labels = Arc::clone(&input);
    let app = control_plane_overview_app(
        source,
        move || CopyTemplates {
            job_summary: labels.job_summary.clone(),
            profile_audit: ProfileTemplates {
                created: labels.profile_created.clone(),
                edited: labels.profile_edited.clone(),
                lifecycle: labels.profile_lifecycle.clone(),
            },
        },
        move || input.generated_at.clone(),
    );
    let mut request = Request::builder()
        .method(case.method.as_str())
        .uri(format!("{PATH}{}", case.query))
        .header("x-catalog-permission", "catalog.view")
        .header("x-user-id", "usr_test")
        .body(Body::empty())
        .map_err(|_| "invalid synthetic request")?;
    if let Some(permissions) = &case.permissions {
        request
            .extensions_mut()
            .insert(ControlPlaneOverviewAccess::from_resolved_actor(
                permissions,
                (!case.scope_missing).then(scope),
            ));
    }
    let response = app
        .router()
        .oneshot(request)
        .await
        .map_err(|_| "route service refused")?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let body = response
        .into_body()
        .collect()
        .await
        .map_err(|_| "body refused")?
        .to_bytes();
    let mut reads = calls.lock().expect("test counters").clone();
    reads.sort_unstable();
    Ok(json!({
        "status": status,
        "contentType": content_type,
        "body": String::from_utf8(body.into()).map_err(|_| "non-text response")?,
        "reads": reads,
    }))
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), &'static str> {
    let mut bytes = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "cannot read fixture")?;
    if bytes.len() as u64 > MAX_BYTES {
        return Err("fixture too large");
    }
    let input = Arc::new(serde_json::from_slice::<Input>(&bytes).map_err(|_| "invalid fixture")?);
    if input.cases.len() > 32 {
        return Err("too many fixture cases");
    }
    let mut responses = Vec::new();
    for case in &input.cases {
        responses.push(wire(Arc::clone(&input), case).await?);
    }
    println!("{}", Value::Array(responses));
    Ok(())
}
