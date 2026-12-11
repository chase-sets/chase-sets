//! Detached Catalog control-plane reads. No serving host installs them here.

mod overview;
mod readiness;
pub mod scrydex_usage;
mod snapshots;
mod wake;
pub use overview::{ControlPlaneOverviewAccess, control_plane_overview_app};
pub use readiness::{ReadinessHost, ReadinessUnavailable, control_plane_readiness_app};
pub use snapshots::{IntegrationSnapshotHost, SnapshotUnavailable, integration_job_snapshots_app};
pub use wake::IntegrationJobWake;

use std::{
    borrow::Cow,
    future::Future,
    io,
    sync::Arc,
    task::{Context, Poll},
    time::{Instant, SystemTime, UNIX_EPOCH},
};

use catalog_control_plane_readiness::overview::read::{
    JobScope,
    job_source::{
        IntegrationJobReads,
        replay::{IntegrationReplay, IntegrationReplayIo},
    },
};
use chase_sets_durable_job_stream::FrameSink;
use corten::answer::{AnyInputs, Format, NotAFeed};
use corten::http::{
    Body, Bytes, HeaderMap, IntoResponse, Response, StatusCode, Uri, request::Parts,
};
use corten::prelude::get;
use corten::{
    Answer, AnyAnswer, App, Caller, Identify, Local, Media, Refused, Route, Routes, ToJson,
};
use percent_encoding::percent_decode_str;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};

const MEDIA: &str = "text/event-stream; charset=utf-8";

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-jobs")]
struct IntegrationJobs;

#[derive(Route)]
#[route("/api/catalog/source-observations/integration-jobs/{job_id}/events")]
struct Events {
    job_id: String,
}

#[derive(Clone, Hash)]
pub struct IntegrationJobAccess {
    can_view: bool,
    tenant: String,
    account: String,
    user: String,
}

impl IntegrationJobAccess {
    /// Only the host may supply the resolved actor and effective event context.
    pub fn from_resolved_context(
        permissions: &[impl AsRef<str>],
        tenant: String,
        account: String,
        user: String,
    ) -> Option<Self> {
        if [&tenant, &account, &user].into_iter().any(String::is_empty) {
            return None;
        }
        Some(Self {
            can_view: permissions.iter().any(|p| p.as_ref() == "catalog.view"),
            tenant,
            account,
            user,
        })
    }
}

impl<S: Sync> Identify<S> for IntegrationJobAccess {
    async fn identify(parts: &Parts, _: &S) -> Result<Self, Refused> {
        match parts.extensions.get::<Self>() {
            Some(actor) if actor.can_view => Ok(actor.clone()),
            Some(_) => Err(Refused::forbidden()),
            None => Err(Refused::sign_in(
                &Local::parse("/access/sign-in").expect("fixed local address"),
            )),
        }
    }
}

#[derive(Debug)]
pub struct ReplayUnavailable;

pub struct ReplayCancellation(mpsc::Sender<Result<Bytes, io::Error>>);

impl ReplayCancellation {
    pub fn is_closed(&self) -> bool {
        self.0.is_closed()
    }

    async fn closed(&self) {
        self.0.closed().await;
    }
}

/// The host keeps the renewal/release task under its own supervisor. Dropping
/// this body grant signals release, including before an admitted body is polled.
pub trait ReplayLease: Send + 'static {
    fn is_live(&self) -> bool;

    /// Check the lease on the host's monotonic clock and register the body's
    /// waker for an expiry, renewal failure, or shutdown.
    fn poll_revoked(&self, cx: &mut Context<'_>) -> Poll<()>;
}

pub trait IntegrationReplayHost: Send + Sync + 'static {
    type Session<'a>: IntegrationReplayIo<Error = ReplayUnavailable>
    where
        Self: 'a;
    type Lease: ReplayLease;

    /// Reject new replay tasks during shutdown and cancel accepted replay
    /// tasks while draining. Lease reconciliation must outlive replay.
    fn spawn_replay(
        &self,
        task: impl Future<Output = ()> + Send + 'static,
    ) -> Result<(), ReplayUnavailable>;

    /// Supply the existing Catalog session, not new authority or a subscription.
    /// Dropping an in-flight read must drain or discard its database session.
    fn session(&self, cancelled: ReplayCancellation) -> Self::Session<'_>;

    fn acquire(
        &self,
        connection_key: &str,
    ) -> impl Future<Output = Result<Option<Self::Lease>, ReplayUnavailable>> + Send;
}

pub fn integration_job_events_app(
    host: impl IntegrationReplayHost,
    reads: IntegrationJobReads,
) -> App {
    let host = Arc::new(host);
    App::new(Routes::new()).api::<IntegrationJobs>(|api| {
        api.route::<Events>(get(
            move |Caller(actor): Caller<IntegrationJobAccess>, uri: Uri, headers: HeaderMap| {
                open(Arc::clone(&host), reads, actor, uri, headers)
            },
        ))
        .errors(error_document)
    })
}

async fn open(
    host: Arc<impl IntegrationReplayHost>,
    reads: IntegrationJobReads,
    actor: IntegrationJobAccess,
    uri: Uri,
    headers: HeaderMap,
) -> WireAnswer {
    let Some(raw_job_id) = uri
        .path()
        .strip_prefix("/api/catalog/source-observations/integration-jobs/")
        .and_then(|path| path.strip_suffix("/events"))
        .filter(|id| !id.is_empty() && !id.contains('/'))
    else {
        return WireAnswer(failure(StatusCode::NOT_FOUND));
    };
    let job_id = decode_segment(raw_job_id).into_owned();
    let scope = JobScope::from_admitted_context(actor.tenant, actor.account, actor.user);
    let last_event_id = last_event_id(&headers);
    let cursor = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find_map(|(name, value)| (name == "cursor").then(|| value.into_owned()));
    let (ready, admitted) = oneshot::channel();
    let (sender, receiver) = mpsc::channel(1);
    let worker_host = Arc::clone(&host);
    let task = async move {
        if sender.is_closed() {
            return;
        }
        let mut session = worker_host.session(ReplayCancellation(sender.clone()));
        let outcome = tokio::select! {
            () = sender.closed() => return,
            outcome = IntegrationReplay::admit_session(&reads, &mut session, &job_id, &scope, utc_ms) => outcome,
        };
        let stream = match outcome {
            Ok(Some(stream)) => stream,
            Ok(None) => {
                let _ = ready.send(Err(failure(StatusCode::NOT_FOUND)));
                return;
            }
            Err(_) => {
                let _ = ready.send(Err(failure(StatusCode::INTERNAL_SERVER_ERROR)));
                return;
            }
        };
        let connection_key = stream.connection_key();
        let acquisition = tokio::select! {
            biased;
            () = sender.closed() => return,
            outcome = worker_host.acquire(&connection_key) => outcome,
        };
        let lease = match acquisition {
            Ok(Some(lease)) if lease.is_live() => lease,
            Ok(None) => {
                let _ = ready.send(Err(failure(StatusCode::TOO_MANY_REQUESTS)));
                return;
            }
            Ok(Some(_)) | Err(_) => {
                let _ = ready.send(Err(failure(StatusCode::SERVICE_UNAVAILABLE)));
                return;
            }
        };
        if ready.send(Ok(lease)).is_err() {
            return;
        }
        let start = Instant::now();
        let outcome = tokio::select! {
            () = sender.closed() => None,
            result = stream.pump(
                &mut session, last_event_id.as_deref(), cursor.as_deref(),
                move || start.elapsed().as_millis() as u64, utc_ms, WireSink(sender.clone()),
            ) => Some(result),
        };
        if outcome.is_some_and(|result| result.is_err()) {
            let _ = sender
                .send(Err(io::Error::other("Catalog stream read failed.")))
                .await;
        }
    };
    if host.spawn_replay(task).is_err() {
        return WireAnswer(failure(StatusCode::SERVICE_UNAVAILABLE));
    }
    match admitted.await {
        Ok(Ok(lease)) => {
            let mut live = Some((receiver, lease));
            let chunks = futures_util::stream::poll_fn(move |cx| {
                let Some((receiver, lease)) = &mut live else {
                    return Poll::Ready(None);
                };
                if lease.poll_revoked(cx).is_ready() {
                    live = None;
                    return Poll::Ready(Some(Err(lease_ended())));
                }
                match receiver.poll_recv(cx) {
                    Poll::Ready(Some(Ok(bytes))) if lease.is_live() => Poll::Ready(Some(Ok(bytes))),
                    Poll::Ready(Some(Ok(_))) => {
                        live = None;
                        Poll::Ready(Some(Err(lease_ended())))
                    }
                    Poll::Ready(end) => {
                        live = None;
                        Poll::Ready(end)
                    }
                    Poll::Pending => Poll::Pending,
                }
            });
            let mut response = Media::stream(MEDIA, chunks).into_response();
            response
                .headers_mut()
                .insert("content-type", MEDIA.parse().unwrap());
            response
                .headers_mut()
                .insert("cache-control", "no-store".parse().unwrap());
            response
                .headers_mut()
                .insert("connection", "keep-alive".parse().unwrap());
            WireAnswer(response)
        }
        Ok(Err(response)) => WireAnswer(response),
        // The host stopped the replay before it could return admission.
        Err(_) => WireAnswer(failure(StatusCode::SERVICE_UNAVAILABLE)),
    }
}

fn last_event_id(headers: &HeaderMap) -> Option<String> {
    // Fetch trims HTTP whitespace and combines repeated fields in wire order.
    let mut values = headers.get_all("last-event-id").iter();
    let mut combined = String::new();
    let append = |value: &corten::http::HeaderValue, into: &mut String| {
        let bytes = value.as_bytes().trim_ascii();
        into.extend(bytes.iter().copied().map(char::from));
    };
    append(values.next()?, &mut combined);
    for value in values {
        combined.push_str(", ");
        append(value, &mut combined);
    }
    Some(combined)
}

fn lease_ended() -> io::Error {
    io::Error::other("Catalog stream lease ended.")
}

fn utc_ms() -> i128 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or_else(
        |error| -(error.duration().as_millis() as i128),
        |time| time.as_millis() as i128,
    )
}

struct WireAnswer(Response);

impl IntoResponse for WireAnswer {
    fn into_response(self) -> Response {
        self.0
    }
}

impl Answer for WireAnswer {
    const FORMAT: Format = Format::Html;
    type Inputs = AnyInputs;
    type Rows = NotAFeed;
    type Kind = AnyAnswer;
}

struct WireSink(mpsc::Sender<Result<Bytes, io::Error>>);

impl FrameSink<ReplayUnavailable> for WireSink {
    async fn write(&mut self, frame: String) -> Result<(), ReplayUnavailable> {
        self.0
            .send(Ok(Bytes::from(frame)))
            .await
            .map_err(|_| ReplayUnavailable)
    }
}

#[derive(ToJson)]
#[serde(transparent)]
struct Document(Value);

fn error_document(status: StatusCode, reason: &str) -> Document {
    let (code, message) = match status {
        StatusCode::UNAUTHORIZED => ("authentication_required", "Authentication required."),
        StatusCode::FORBIDDEN => ("authorization_forbidden", "Forbidden."),
        StatusCode::NOT_FOUND => ("not_found", "Integration job was not found."),
        StatusCode::INTERNAL_SERVER_ERROR => ("internal_error", "Internal server error."),
        StatusCode::TOO_MANY_REQUESTS => (
            "too_many_durable_job_streams",
            "Too many durable job status streams.",
        ),
        StatusCode::SERVICE_UNAVAILABLE => (
            "durable_job_stream_limiter_unavailable",
            "Durable job status streams are temporarily unavailable.",
        ),
        _ => ("request_failed", reason),
    };
    Document(json!({"error": {"code": code, "message": message}}))
}

fn failure(status: StatusCode) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Body::from(error_document(status, "").0.to_string()))
        .expect("fixed error response")
}

// Like Hono, preserve an invalid consecutive escape run and decode later valid runs.
fn decode_segment(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    let is_escape = |i| {
        matches!(bytes.get(i..i + 3), Some([b'%', hi, lo])
        if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut end, mut start) = (0, 0);
    let mut result = String::new();
    while end < bytes.len() {
        if !is_escape(end) {
            end += 1;
            continue;
        }
        result.push_str(&raw[start..end]);
        let run_start = end;
        while is_escape(end) {
            end += 3;
        }
        let run = &raw[run_start..end];
        result.push_str(
            &percent_decode_str(run)
                .decode_utf8()
                .unwrap_or(Cow::Borrowed(run)),
        );
        start = end;
    }
    if start == 0 {
        Cow::Borrowed(raw)
    } else {
        result.push_str(&raw[start..]);
        Cow::Owned(result)
    }
}
