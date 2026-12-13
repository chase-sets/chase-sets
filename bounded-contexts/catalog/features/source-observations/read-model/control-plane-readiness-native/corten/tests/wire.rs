use std::{
    future::{Future, pending},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, Waker},
    time::Duration,
};

use catalog_control_plane_readiness::overview::read::job_source::{
    IntegrationJobReads, Row, replay::IntegrationReplayIo,
};
use catalog_integration_job_corten::{
    IntegrationJobAccess, IntegrationJobWake, IntegrationReplayHost, ReplayCancellation,
    ReplayLease, ReplayUnavailable, integration_job_events_app,
};
use chase_sets_durable_job_stream::{ReadEventPage, StoredJobEvent};
use corten::{
    Router,
    http::{Body, Request, Response},
};
use http_body_util::BodyExt;
use serde_json::{
    Value, json,
    value::{RawValue, to_raw_value},
};
use tokio::sync::watch;
use tower::ServiceExt;

#[path = "wire/platform_supervisor.rs"]
mod platform_supervisor;

const PATH: &str = "/api/catalog/source-observations/integration-jobs/";
const ID: &str = "job/%+";
const TIME: &str = "2026-12-10T12:00:00.000Z";

#[derive(Clone, Debug, PartialEq, Eq)]
enum Call {
    Open,
    Job(String),
    JobDropped,
    Acquire(String),
    AcquireDropped,
    History(String, i32),
    Waiting,
    WaitDropped,
    Release,
}

#[derive(Clone, Default)]
struct Host {
    calls: Arc<Mutex<Vec<Call>>>,
    grant: Arc<Mutex<Grant>>,
    shutdown: Arc<Shutdown>,
    wake: Option<WakeFixture>,
    scenario: Scenario,
}

#[derive(Clone)]
struct WakeFixture {
    waiter: IntegrationJobWake,
    visible: Arc<AtomicBool>,
}

struct Shutdown(watch::Sender<bool>);

impl Default for Shutdown {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}

#[derive(Default)]
struct Grant {
    revoked: bool,
    body: Option<Waker>,
}

#[derive(Clone, Copy, Default)]
enum Scenario {
    #[default]
    Valid,
    Full,
    Unavailable,
    PendingLease,
    WrongKind,
    ReadFailure,
    PendingJob,
    Idle,
    OneRunningEvent,
}

struct Session {
    host: Host,
    cancel: ReplayCancellation,
}

struct Lease(Host);

impl ReplayLease for Lease {
    fn is_live(&self) -> bool {
        !self.0.grant.lock().unwrap().revoked
    }

    fn poll_revoked(&self, cx: &mut Context<'_>) -> Poll<()> {
        let mut grant = self.0.grant.lock().unwrap();
        if grant.revoked {
            Poll::Ready(())
        } else {
            grant.body = Some(cx.waker().clone());
            Poll::Pending
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.0.record(Call::Release);
    }
}

struct CancellationTrace(Host, Call);

impl Drop for CancellationTrace {
    fn drop(&mut self) {
        self.0.record(self.1.clone());
    }
}

impl IntegrationReplayHost for Host {
    type Session<'a> = Session;
    type Lease = Lease;

    fn spawn_replay(
        &self,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), ReplayUnavailable> {
        let mut shutdown = self.shutdown.0.subscribe();
        if *shutdown.borrow() {
            return Err(ReplayUnavailable);
        }
        tokio::spawn(async move {
            tokio::select! {
                biased;
                _ = shutdown.wait_for(|closed| *closed) => {}
                () = task => {}
            }
        });
        Ok(())
    }

    fn session(&self, cancel: ReplayCancellation) -> Session {
        self.record(Call::Open);
        Session {
            host: self.clone(),
            cancel,
        }
    }

    async fn acquire(&self, connection_key: &str) -> Result<Option<Lease>, ReplayUnavailable> {
        self.record(Call::Acquire(connection_key.to_owned()));
        match self.scenario {
            Scenario::Full => Ok(None),
            Scenario::Unavailable => Err(ReplayUnavailable),
            Scenario::PendingLease => {
                let _cancellation = CancellationTrace(self.clone(), Call::AcquireDropped);
                pending().await
            }
            _ => Ok(Some(Lease(self.clone()))),
        }
    }
}

impl ReadEventPage for Session {
    type Snapshot = Box<RawValue>;
    type Error = ReplayUnavailable;

    async fn select_event_page(
        &mut self,
        statement: &str,
        id: &str,
        cursor: i32,
    ) -> Result<Vec<StoredJobEvent<Self::Snapshot>>, ReplayUnavailable> {
        assert!(statement.contains("FROM catalog_source_observation_integration_job_events"));
        self.host.record(Call::History(id.into(), cursor));
        if let Some(wake) = &self.host.wake {
            return Ok(if cursor < 8 && wake.visible.load(Ordering::SeqCst) {
                vec![StoredJobEvent {
                    sequence: 8,
                    event_name: "job.status".into(),
                    snapshot: to_raw_value(
                        &json!({"jobId": id, "status": "completed", "result": null}),
                    )
                    .unwrap(),
                    created_at: TIME.into(),
                }]
            } else {
                vec![]
            });
        }
        if matches!(self.host.scenario, Scenario::Idle) {
            return Ok(vec![]);
        }
        Ok([(8, "running"), (9, "completed")]
            .into_iter()
            .filter(|(sequence, _)| {
                !matches!(self.host.scenario, Scenario::OneRunningEvent) || *sequence == 8
            })
            .filter(|(sequence, _)| *sequence > cursor)
            .map(|(sequence, status)| StoredJobEvent {
                sequence,
                event_name: "job.status".into(),
                snapshot: to_raw_value(&json!({"jobId": id, "status": status, "result": null}))
                    .unwrap(),
                created_at: TIME.into(),
            })
            .collect())
    }
}

impl IntegrationReplayIo for Session {
    fn cancelled(&self) -> bool {
        self.cancel.is_closed()
    }

    async fn read_current_job(
        &mut self,
        statement: &str,
        id: &str,
    ) -> Result<Option<Row>, ReplayUnavailable> {
        assert!(statement.ends_with(
            "FROM catalog_source_observation_integration_durable_jobs WHERE job_id = $1"
        ));
        self.host.record(Call::Job(id.into()));
        if matches!(self.host.scenario, Scenario::PendingJob) {
            let _cancellation = CancellationTrace(self.host.clone(), Call::JobDropped);
            return pending().await;
        }
        if matches!(self.host.scenario, Scenario::ReadFailure) {
            return Err(ReplayUnavailable);
        }
        let kind = if matches!(self.host.scenario, Scenario::WrongKind) {
            "catalog-sync-scope"
        } else {
            "import"
        };
        Ok((id == ID).then(|| serde_json::from_value(json!({
            "job_id": ID, "job_kind": kind, "status": "queued",
            "event_context": {
                "tenantId": "tenant", "audit": {"forAccountId": "account", "performedByUserId": "user"}
            },
            "payload": {"action": "import", "scope": {"provider": "tcgdex"}}, "progress": {"phase": "queued"},
            "created_at": TIME, "updated_at": TIME,
        })).unwrap()))
    }

    async fn wait_for_job(
        &mut self,
        id: &str,
        _: u64,
        poll: Duration,
    ) -> Result<(), ReplayUnavailable> {
        assert_eq!(id, ID);
        self.host.record(Call::Waiting);
        let _waiting = CancellationTrace(self.host.clone(), Call::WaitDropped);
        if let Some(wake) = &self.host.wake {
            return wake.waiter.wait_for_job(id, poll, &self.cancel).await;
        }
        pending().await
    }
}

impl Host {
    fn close(&self) {
        self.shutdown.0.send_replace(true);
    }

    fn revoke(&self) {
        let wake = {
            let mut grant = self.grant.lock().unwrap();
            grant.revoked = true;
            grant.body.take()
        };
        if let Some(waker) = wake {
            waker.wake();
        }
    }

    fn record(&self, call: Call) {
        self.calls.lock().unwrap().push(call);
    }
    fn trace(&self) -> Vec<Call> {
        self.calls.lock().unwrap().clone()
    }
    fn router(&self) -> Router {
        integration_job_events_app(
            self.clone(),
            IntegrationJobReads::from_installed_extensions(false),
        )
        .router()
    }
}

fn actor(permissions: &[&str], user: &str) -> Option<IntegrationJobAccess> {
    IntegrationJobAccess::from_resolved_context(
        permissions,
        "tenant".into(),
        "account".into(),
        user.into(),
    )
}

async fn request(
    host: &Host,
    method: &str,
    suffix: &str,
    access: Option<IntegrationJobAccess>,
) -> Response {
    mounted_request(host.router(), method, suffix, access).await
}

async fn mounted_request(
    router: Router,
    method: &str,
    suffix: &str,
    access: Option<IntegrationJobAccess>,
) -> Response {
    let mut request = Request::builder()
        .method(method)
        .uri(format!("{PATH}{suffix}"))
        .header("last-event-id", "job-event:7")
        .header("x-catalog-permission", "catalog.view")
        .header("x-user-id", "user")
        .body(Body::empty())
        .unwrap();
    if let Some(access) = access {
        request.extensions_mut().insert(access);
    }
    tokio::time::timeout(Duration::from_secs(2), router.oneshot(request))
        .await
        .unwrap()
        .unwrap()
}

async fn body(response: Response) -> String {
    let bytes = tokio::time::timeout(Duration::from_secs(2), response.into_body().collect())
        .await
        .unwrap()
        .unwrap()
        .to_bytes();
    String::from_utf8(bytes.to_vec()).unwrap()
}

#[tokio::test]
async fn denied_requests_do_not_construct_a_session_or_lease() {
    let host = Host::default();
    for (access, status, code) in [
        (None, 401, "authentication_required"),
        (
            actor(&["catalog.manage"], "user"),
            403,
            "authorization_forbidden",
        ),
    ] {
        let response = request(&host, "GET", "job%2F%25+/events", access).await;
        assert_eq!(response.status(), status);
        assert!(!response.headers().contains_key("location"));
        assert_eq!(
            serde_json::from_str::<Value>(&body(response).await).unwrap()["error"]["code"],
            code
        );
    }
    assert!(host.trace().is_empty());
}

#[tokio::test]
async fn closed_host_refuses_before_opening_catalog_or_acquiring_capacity() {
    let host = Host::default();
    host.close();
    let response = request(
        &host,
        "GET",
        "job%2F%25+/events",
        actor(&["catalog.view"], "user"),
    )
    .await;
    assert_eq!(response.status(), 503);
    assert_eq!(
        serde_json::from_str::<Value>(&body(response).await).unwrap()["error"]["code"],
        "durable_job_stream_limiter_unavailable"
    );
    assert!(host.trace().is_empty());
}

#[tokio::test]
async fn shutdown_cancels_admission_before_acquiring_capacity() {
    let host = Host {
        scenario: Scenario::PendingJob,
        ..Default::default()
    };
    let (response, ()) = tokio::join!(
        request(
            &host,
            "GET",
            "job%2F%25+/events",
            actor(&["catalog.view"], "user"),
        ),
        async {
            wait_for(&host, Call::Job(ID.into())).await;
            host.close();
        },
    );
    assert_eq!(response.status(), 503);
    assert_eq!(
        serde_json::from_str::<Value>(&body(response).await).unwrap()["error"]["code"],
        "durable_job_stream_limiter_unavailable"
    );
    assert_eq!(
        host.trace(),
        [Call::Open, Call::Job(ID.into()), Call::JobDropped]
    );
}

#[tokio::test]
async fn shutdown_cancels_the_admitted_wait_before_the_client_polls_the_body() {
    let host = Host {
        scenario: Scenario::Idle,
        ..Default::default()
    };
    let response = request(
        &host,
        "GET",
        "job%2F%25+/events",
        actor(&["catalog.view"], "user"),
    )
    .await;
    assert_eq!(response.status(), 200);
    wait_for(&host, Call::Waiting).await;
    host.close();
    wait_for(&host, Call::WaitDropped).await;
    assert!(body(response).await.is_empty());
    assert_eq!(
        host.trace(),
        [
            Call::Open,
            Call::Job(ID.into()),
            Call::Acquire("account:account:user:user".into()),
            Call::History(ID.into(), 7),
            Call::Job(ID.into()),
            Call::Waiting,
            Call::WaitDropped,
            Call::Release,
        ]
    );
}

#[tokio::test]
async fn a_disconnected_request_drops_its_pending_lease_admission() {
    let host = Host {
        scenario: Scenario::PendingLease,
        ..Default::default()
    };
    let request_host = host.clone();
    let request_task = tokio::spawn(async move {
        request(
            &request_host,
            "GET",
            "job%2F%25+/events",
            actor(&["catalog.view"], "user"),
        )
        .await
    });
    let acquire = Call::Acquire("account:account:user:user".into());
    wait_for(&host, acquire.clone()).await;
    request_task.abort();
    assert!(request_task.await.unwrap_err().is_cancelled());
    wait_for(&host, Call::AcquireDropped).await;
    assert_eq!(
        host.trace(),
        [
            Call::Open,
            Call::Job(ID.into()),
            acquire,
            Call::AcquireDropped
        ]
    );
}

#[tokio::test]
async fn refusal_precedes_the_history_and_keeps_wire_status_distinct() {
    for (scenario, user, expected, code) in [
        (Scenario::Valid, "foreign", 404, "not_found"),
        (Scenario::WrongKind, "user", 404, "not_found"),
        (Scenario::ReadFailure, "user", 500, "internal_error"),
        (Scenario::Full, "user", 429, "too_many_durable_job_streams"),
        (
            Scenario::Unavailable,
            "user",
            503,
            "durable_job_stream_limiter_unavailable",
        ),
    ] {
        let host = Host {
            scenario,
            ..Default::default()
        };
        let response = request(
            &host,
            "GET",
            "job%2F%25+/events",
            actor(&["catalog.view"], user),
        )
        .await;
        assert_eq!(response.status(), expected);
        assert_eq!(
            serde_json::from_str::<Value>(&body(response).await).unwrap()["error"]["code"],
            code
        );
        let mut expected_calls = vec![Call::Open, Call::Job(ID.into())];
        if expected == 429 || expected == 503 {
            expected_calls.push(Call::Acquire("account:account:user:user".into()));
        }
        assert_eq!(host.trace(), expected_calls);
    }
}

#[tokio::test]
async fn event_frames_resume_after_header_and_release_the_host_lease() {
    let host = Host::default();
    let response = request(
        &host,
        "GET",
        "job%2F%25+/events?cursor=1&user=other",
        actor(&["catalog.view"], "user"),
    )
    .await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers()["content-type"],
        "text/event-stream; charset=utf-8"
    );
    // Corten adds private to the incumbent no-store policy for this caller-bound response.
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["connection"], "keep-alive");
    let wire = body(response).await;
    assert!(wire.starts_with("id: 8\nevent: job.status\n"));
    assert!(wire.contains("\n\nid: 9\nevent: job.status\n"));
    assert!(wire.contains(r#""status":"completed""#));
    assert_eq!(
        host.trace(),
        [
            Call::Open,
            Call::Job(ID.into()),
            Call::Acquire("account:account:user:user".into()),
            Call::History(ID.into(), 7),
            Call::Release,
        ]
    );
}

#[tokio::test]
async fn head_and_dropped_responses_release_without_a_body_consumer() {
    for method in ["HEAD", "GET"] {
        let host = Host {
            scenario: Scenario::Idle,
            ..Default::default()
        };
        let response = request(
            &host,
            method,
            "job%2F%25+/events",
            actor(&["catalog.view"], "user"),
        )
        .await;
        assert_eq!(response.status(), 200);
        if method == "HEAD" {
            assert!(body(response).await.is_empty());
        } else {
            drop(response);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while !host.trace().contains(&Call::Release) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            host.trace()
                .iter()
                .filter(|call| **call == Call::Release)
                .count(),
            1
        );
    }
}

#[tokio::test]
async fn revoked_grant_cannot_send_a_buffered_event() {
    let host = Host {
        scenario: Scenario::OneRunningEvent,
        ..Default::default()
    };
    let response = request(
        &host,
        "GET",
        "job%2F%25+/events",
        actor(&["catalog.view"], "user"),
    )
    .await;
    assert_eq!(response.status(), 200);
    // Advancing the replay to 8 proves the first event was enqueued, not
    // merely read, before the response body was polled.
    wait_for(&host, Call::History(ID.to_owned(), 8)).await;
    wait_for(&host, Call::Waiting).await;
    host.revoke();
    let mut body = response.into_body();
    let frame = tokio::time::timeout(Duration::from_secs(2), body.frame())
        .await
        .unwrap()
        .unwrap();
    assert!(frame.is_err(), "revoked body emitted buffered event data");
    assert!(body.frame().await.is_none());
    wait_for(&host, Call::WaitDropped).await;
    assert_eq!(
        host.trace()
            .iter()
            .filter(|call| **call == Call::Release)
            .count(),
        1
    );
}

#[tokio::test]
async fn revocation_wakes_an_idle_body_and_drops_its_pending_wait() {
    let host = Host {
        scenario: Scenario::Idle,
        ..Default::default()
    };
    let response = request(
        &host,
        "GET",
        "job%2F%25+/events",
        actor(&["catalog.view"], "user"),
    )
    .await;
    assert_eq!(response.status(), 200);
    wait_for(&host, Call::Waiting).await;
    let response_task = tokio::spawn(async move {
        let mut body = response.into_body();
        assert!(body.frame().await.unwrap().is_err());
        assert!(body.frame().await.is_none());
    });
    tokio::time::timeout(Duration::from_secs(2), async {
        while host.grant.lock().unwrap().body.is_none() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    host.revoke();
    tokio::time::timeout(Duration::from_secs(2), response_task)
        .await
        .unwrap()
        .unwrap();
    wait_for(&host, Call::WaitDropped).await;
    assert_eq!(
        host.trace()
            .iter()
            .filter(|call| **call == Call::Release)
            .count(),
        1
    );
}

#[tokio::test]
async fn an_already_revoked_grant_refuses_before_history() {
    let host = Host::default();
    host.revoke();
    let response = request(
        &host,
        "GET",
        "job%2F%25+/events",
        actor(&["catalog.view"], "user"),
    )
    .await;
    assert_eq!(response.status(), 503);
    assert_eq!(
        host.trace(),
        [
            Call::Open,
            Call::Job(ID.to_owned()),
            Call::Acquire("account:account:user:user".to_owned()),
            Call::Release
        ]
    );
}

async fn wait_for(host: &Host, expected: Call) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while !host.trace().contains(&expected) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn path_is_decoded_once_and_keeps_malformed_runs_literal() {
    for (encoded, decoded) in [
        ("job%252F%25+", "job%2F%+"),
        ("job%FF%20-%41", "job%FF%20-A"),
    ] {
        let host = Host::default();
        let response = request(
            &host,
            "GET",
            &format!("{encoded}/events"),
            actor(&["catalog.view"], "user"),
        )
        .await;
        assert_eq!(response.status(), 404);
        assert_eq!(host.trace(), [Call::Open, Call::Job(decoded.into())]);
    }
}
