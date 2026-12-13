//! Reads synthetic Catalog job/event rows from stdin; no network or database adapter.

use std::{
    collections::VecDeque,
    future::Future,
    io::{self, Read},
    sync::{Arc, Mutex},
    task::{Context, Poll},
    time::Duration,
};

use catalog_control_plane_readiness::overview::read::job_source::{
    IntegrationJobReads, Row, replay::IntegrationReplayIo,
};
use catalog_integration_job_corten::{
    IntegrationJobAccess, IntegrationReplayHost, ReplayCancellation, ReplayLease,
    ReplayUnavailable, integration_job_events_app,
};
use chase_sets_durable_job_stream::{ReadEventPage, StoredJobEvent};
use corten::http::{Body, HeaderValue, Request};
use http_body_util::BodyExt;
use serde_json::{Value, json, value::RawValue};
use tower::ServiceExt;

type Input = (
    String,              // mounted target, including the raw path and query
    Vec<String>,         // individual Last-Event-ID fields in wire order
    Option<[String; 3]>, // resolved tenant/account/user, not request headers
    Vec<String>,         // resolved permissions
    bool,                // extension job kinds installed
    Vec<Vec<Value>>,     // ordered raw query replies
);

struct Transcript {
    replies: VecDeque<Vec<Value>>,
    reads: Vec<Value>,
}

#[derive(Clone)]
struct Fixture(Arc<Mutex<Transcript>>);

struct Session(Fixture, ReplayCancellation);

struct Permit;

impl ReplayLease for Permit {
    fn is_live(&self) -> bool {
        true
    }

    fn poll_revoked(&self, _: &mut Context<'_>) -> Poll<()> {
        Poll::Pending
    }
}

impl IntegrationReplayHost for Fixture {
    type Session<'a> = Session;
    type Lease = Permit;

    fn spawn_replay(
        &self,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), ReplayUnavailable> {
        tokio::spawn(task);
        Ok(())
    }

    fn session(&self, cancelled: ReplayCancellation) -> Session {
        Session(self.clone(), cancelled)
    }

    async fn acquire(&self, _: &str) -> Result<Option<Permit>, ReplayUnavailable> {
        Ok(Some(Permit))
    }
}

impl Fixture {
    fn read(&self, read: Value) -> Vec<Value> {
        let mut transcript = self.0.lock().unwrap();
        transcript.reads.push(read);
        transcript
            .replies
            .pop_front()
            .expect("unexpected fixture read")
    }
}

impl ReadEventPage for Session {
    type Snapshot = Box<RawValue>;
    type Error = ReplayUnavailable;

    async fn select_event_page(
        &mut self,
        sql: &str,
        id: &str,
        cursor: i32,
    ) -> Result<Vec<StoredJobEvent<Self::Snapshot>>, ReplayUnavailable> {
        self.0
            .read(json!({"kind": "history", "sql": sql, "parameters": [id, cursor]}))
            .into_iter()
            .map(|row| {
                let sequence = row["sequence"].as_i64().and_then(|n| i32::try_from(n).ok());
                Ok(StoredJobEvent {
                    sequence: sequence.ok_or(ReplayUnavailable)?,
                    event_name: row["event_name"].as_str().ok_or(ReplayUnavailable)?.into(),
                    snapshot: serde_json::value::to_raw_value(
                        row.get("snapshot").ok_or(ReplayUnavailable)?,
                    )
                    .map_err(|_| ReplayUnavailable)?,
                    created_at: row["created_at"].as_str().ok_or(ReplayUnavailable)?.into(),
                })
            })
            .collect()
    }
}

impl IntegrationReplayIo for Session {
    fn cancelled(&self) -> bool {
        self.1.is_closed()
    }

    async fn read_current_job(
        &mut self,
        sql: &str,
        id: &str,
    ) -> Result<Option<Row>, ReplayUnavailable> {
        let mut rows = self
            .0
            .read(json!({"kind": "job", "sql": sql, "parameters": [id]}));
        assert!(rows.len() <= 1, "expected at most one by-id row");
        rows.pop()
            .map(|row| serde_json::from_value(row).map_err(|_| ReplayUnavailable))
            .transpose()
    }

    async fn wait_for_job(
        &mut self,
        _: &str,
        _: u64,
        _: Duration,
    ) -> Result<(), ReplayUnavailable> {
        panic!("finite replay must not reach the wait port");
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut input = Vec::new();
    io::stdin()
        .take(512 * 1024)
        .read_to_end(&mut input)
        .unwrap();
    let (target, last_event_id, owner, permissions, extensions, replies): Input =
        serde_json::from_slice(&input).expect("expected one synthetic Catalog replay fixture");
    let fixture = Fixture(Arc::new(Mutex::new(Transcript {
        replies: replies.into(),
        reads: vec![],
    })));
    let mut request = Request::builder()
        .uri(target)
        .header("x-catalog-permission", "catalog.view")
        .header("x-user-id", "usr_spoofed");
    for header in last_event_id {
        let bytes: Vec<u8> = header
            .chars()
            .map(|character| u8::try_from(u32::from(character)).expect("Fetch ByteString"))
            .collect();
        request = request.header("last-event-id", HeaderValue::from_bytes(&bytes).unwrap());
    }
    let mut request = request.body(Body::empty()).unwrap();
    if let Some([tenant, account, user]) = owner {
        let actor =
            IntegrationJobAccess::from_resolved_context(&permissions, tenant, account, user)
                .expect("expected a complete synthetic owner");
        request.extensions_mut().insert(actor);
    }
    let router = integration_job_events_app(
        fixture.clone(),
        IntegrationJobReads::from_installed_extensions(extensions),
    )
    .router();
    let wire = tokio::time::timeout(Duration::from_secs(3), async {
        let response = router.oneshot(request).await.unwrap();
        let (parts, body) = response.into_parts();
        let header = |name: &str| {
            parts
                .headers
                .get(name)
                .and_then(|value| value.to_str().ok())
        };
        let body = body.collect().await.expect("finite response").to_bytes();
        let transcript = fixture.0.lock().unwrap();
        assert!(transcript.replies.is_empty(), "unused fixture reads");
        json!({
            "status": parts.status.as_u16(),
            "media": header("content-type"),
            "cache": header("cache-control"),
            "connection": header("connection"),
            "body": std::str::from_utf8(&body).expect("text response"),
            "reads": transcript.reads,
        })
    })
    .await
    .expect("bounded synthetic replay");
    println!("{wire}");
}
