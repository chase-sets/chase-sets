//! Hands a request this process does not own to the TypeScript API, and its answer back.
//!
//! It is a layer around the whole Corten app rather than a route: a relayed request meets none of
//! Corten's stages, so the caller sees the TypeScript API's own status, headers and bytes, and a
//! stream runs for as long as that API keeps it open.

use crate::{
    errors,
    native::{HandedOver, Matched, Native, SLOW},
    observe::Handovers,
    ownership::{Left, Ownership, Why},
    pages,
};
use chase_sets_api_mounts::Answer;
use chase_sets_platform_control_api::health;
use corten::http::{
    Body, Bytes, HeaderMap, HeaderName, HeaderValue, IntoResponse, Method, Request, Response,
    StatusCode, Uri, header, uri,
};
use hyper_util::{
    client::legacy::{Client, connect::HttpConnector},
    rt::{TokioExecutor, TokioTimer},
};
use std::{
    fmt,
    future::Future,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, oneshot};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Node closes a connection that has been idle for five seconds. Letting go of it first keeps a
/// request from being written to one that is about to close.
const IDLE_TIMEOUT: Duration = Duration::from_secs(4);
/// How many bytes the system keeps of an answer until this process reads them, and of a request until the
/// TypeScript API does. Linux doubles both. That API is in the same pod, where one segment is up to 64 KB: with
/// less than two of them the sender waits 40 ms for each acknowledgement.
const TO_READ: usize = 64 * 1024;
const TO_SEND: usize = 128 * 1024;
/// How far an answer is read ahead of its caller, how far a body is written ahead of the TypeScript API, and
/// the longest head an answer may have. Left alone it is 400 KB.
const AHEAD: usize = 32 * 1024;
/// How many answers that are longer than `AHEAD` are passed on at once. A caller who takes nothing keeps
/// about 300 KB of the container's memory for each until Corten cuts it, so there has to be a last one.
const CARRIED: usize = 128;
/// For the head of an answer in turn. Its caller may be gone, so something else has to end it.
const IN_TURN_TIMEOUT: Duration = Duration::from_secs(60);
/// How long a caller who is slow to take the answer keeps its turn from others after that.
const TURN_LIMIT: Duration = Duration::from_secs(30);

/// What Kubernetes asks of this process itself, and where Corten answers it. Corten's own paths are
/// the TypeScript API's too. Callers mean that one, so they are relayed unless there is none: where this
/// host answers for the whole API (`platform-health`), it answers them, and `/health`, which is
/// `/api/health` by another name.
const OWN_HEALTH: [(&str, &str); 2] = [
    ("/native-host/live", "/health/live"),
    ("/native-host/ready", "/health/ready"),
];

const HEALTH: &str = "/health";

/// Headers about one connection rather than the message (RFC 9110, 7.6.1).
const HOP_BY_HOP: [HeaderName; 8] = [
    header::CONNECTION,
    HeaderName::from_static("keep-alive"),
    HeaderName::from_static("proxy-connection"),
    header::PROXY_AUTHENTICATE,
    header::TE,
    header::TRAILER,
    header::TRANSFER_ENCODING,
    header::UPGRADE,
];

/// The TypeScript API's address: `http://platform-api:8080`.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Upstream(uri::Authority);

#[derive(Debug, Eq, PartialEq)]
pub struct UpstreamRefused;

impl fmt::Display for UpstreamRefused {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("the upstream is an http:// address with a host, a port and nothing else")
    }
}

impl std::str::FromStr for Upstream {
    type Err = UpstreamRefused;

    fn from_str(value: &str) -> Result<Self, UpstreamRefused> {
        let uri: Uri = value.parse().map_err(|_| UpstreamRefused)?;
        let authority = uri.authority().ok_or(UpstreamRefused)?;
        let plain = uri.scheme() == Some(&uri::Scheme::HTTP)
            && uri.path_and_query().is_none_or(|rest| rest.as_str() == "/")
            && !authority.as_str().contains('@')
            && !authority.host().is_empty()
            && authority.port_u16().is_some_and(|port| port != 0);
        plain
            .then(|| Self(authority.clone()))
            .ok_or(UpstreamRefused)
    }
}

struct Shared {
    upstream: Upstream,
    ownership: Ownership,
    native: Native,
    handovers: Handovers,
    client: Client<HttpConnector, Body>,
    carried: Arc<Semaphore>,
}

/// The layer that decides, before any other step, who answers a request.
#[derive(Clone)]
pub struct Relay(Arc<Shared>);

impl Relay {
    pub fn new(
        upstream: Upstream,
        ownership: Ownership,
        native: Native,
        handovers: Handovers,
    ) -> Self {
        let mut connector = HttpConnector::new();
        connector.set_connect_timeout(Some(CONNECT_TIMEOUT));
        connector.set_nodelay(true);
        connector.set_recv_buffer_size(Some(TO_READ));
        connector.set_send_buffer_size(Some(TO_SEND));
        // The client asks again only for a request it never began to write, so nothing the upstream
        // may have seen is sent twice.
        let client = Client::builder(TokioExecutor::new())
            .pool_idle_timeout(IDLE_TIMEOUT)
            .pool_timer(TokioTimer::new())
            .http1_max_buf_size(AHEAD)
            .build(connector);
        Self(Arc::new(Shared {
            upstream,
            ownership,
            native,
            handovers,
            client,
            carried: Arc::new(Semaphore::new(CARRIED)),
        }))
    }

    /// Sends a request on and passes its answer back, if there is a place for one of its length. A read
    /// without one is told to come again. A write may have been done, so its answer is passed on. Every request
    /// for the TypeScript API comes through here, where it is counted, and refused if the host is to answer alone.
    async fn pass(&self, request: Request, left: Left) -> Response {
        if !self.0.handovers.count(request.method(), left) {
            return if left.is_unknown() {
                not_found()
            } else {
                not_native()
            };
        }
        let is_read = [Method::GET, Method::HEAD].contains(request.method());
        let answer = self.forward(request).await;
        if !is_long(&answer) {
            return answer;
        }
        match self.0.carried.clone().try_acquire_owned() {
            Ok(place) => answer.map(|body| Body::new(Holding { body, held: place })),
            Err(_) if is_read => {
                tracing::warn!(
                    r#type = "platform-api.native.relay-full",
                    "Too many long answers are being passed on."
                );
                errors::response(Answer::busy())
            }
            Err(_) => answer,
        }
    }

    async fn forward(&self, mut request: Request) -> Response {
        let method = request.method().clone();
        let path = request
            .uri()
            .path_and_query()
            .cloned()
            .unwrap_or_else(|| uri::PathAndQuery::from_static("/"));
        let target = Uri::builder()
            .scheme(uri::Scheme::HTTP)
            .authority(self.0.upstream.0.clone())
            .path_and_query(path)
            .build();
        let Ok(target) = target else {
            return unavailable();
        };
        *request.uri_mut() = target;
        drop_connection_headers(request.headers_mut());
        // Corten has already told a waiting client to go on.
        request.headers_mut().remove(header::EXPECT);
        match self.0.client.request(request).await {
            Ok(answer) => {
                let (mut parts, body) = answer.into_parts();
                drop_connection_headers(&mut parts.headers);
                parts.extensions.clear();
                Response::from_parts(parts, Body::new(body))
            }
            Err(error) => {
                // Never the target or the cause's own text: a query may hold a token.
                tracing::error!(%method, connect = error.is_connect(), "Relayed request got no answer.");
                unavailable()
            }
        }
    }
}

/// Whether an answer may keep all of its connection's buffers full. One without a length may, but for a
/// stream of events, which says little and lasts.
fn is_long(answer: &Response) -> bool {
    let length = http_body::Body::size_hint(answer.body()).upper();
    let kind = answer.headers().get(header::CONTENT_TYPE);
    let is_stream = kind.is_some_and(|kind| kind.as_bytes().starts_with(b"text/event-stream"));
    length.map_or(!is_stream, |length| length > AHEAD as u64)
}

/// A body that keeps something until it has been taken, or its caller has gone.
pub(crate) struct Holding<T> {
    pub body: Body,
    #[expect(dead_code, reason = "held for its drop")]
    pub held: T,
}

impl<T: Unpin> http_body::Body for Holding<T> {
    type Data = Bytes;
    type Error = <Body as http_body::Body>::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<Result<http_body::Frame<Bytes>, Self::Error>>> {
        Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        self.body.size_hint()
    }
}

/// A request as it came, for a handler that leaves it to the TypeScript API. The first request has its
/// body: nothing reads that of a read, and that of a write comes back with [`HandedOver`].
fn again(request: &Request) -> Request {
    let mut again = Request::new(Body::empty());
    *again.method_mut() = request.method().clone();
    *again.uri_mut() = request.uri().clone();
    *again.headers_mut() = request.headers().clone();
    again.headers_mut().remove(header::CONTENT_LENGTH);
    again
}

/// Waits for the answer to a request that was sent on in its turn. The turn lasts until the answer has
/// been taken, for which its caller has `to_take`. The TypeScript API makes an answer whose caller has left
/// as well, so that one keeps its turn until it has begun, or `to_begin` is over.
async fn in_turn(
    turn: Arc<OwnedSemaphorePermit>,
    forward: impl Future<Output = Response> + Send + 'static,
    [to_begin, to_take]: [Duration; 2],
) -> Response {
    let answering = tokio::spawn(async move {
        let answer = tokio::time::timeout(to_begin, forward).await;
        let (until_ended, ended) = oneshot::channel::<()>();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(to_take, ended).await;
            drop(turn);
        });
        let answer = answer.unwrap_or_else(|_| unavailable());
        answer.map(|body| {
            Body::new(Holding {
                body,
                held: until_ended,
            })
        })
    });
    answering.await.unwrap_or_else(|_| unavailable())
}

/// The TypeScript API did not answer. A request that was already written may still have taken
/// effect, so a caller treats a refused write as one with an unknown outcome.
fn unavailable() -> Response {
    unkept(errors::failure(
        StatusCode::BAD_GATEWAY,
        "upstream_unavailable",
        "The service is temporarily unavailable. Please try again.",
    ))
}

/// Only the TypeScript API could answer, and this host does not ask it. Nothing was done.
fn not_native() -> Response {
    unkept(errors::failure(
        StatusCode::NOT_IMPLEMENTED,
        "not_native",
        "This request cannot be answered here.",
    ))
}

/// Nobody has this address. The TypeScript API's words for it, which are its framework's.
fn not_found() -> Response {
    let kind = [(header::CONTENT_TYPE, "text/plain; charset=UTF-8")];
    (StatusCode::NOT_FOUND, kind, "404 Not Found").into_response()
}

fn unkept(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn drop_connection_headers(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|name| name.trim().parse::<HeaderName>().ok())
        // A message's length and host are never one connection's to take away, and neither is where
        // it came from.
        .filter(|name| {
            !["content-length", "host", "x-forwarded-for", "x-real-ip"].contains(&name.as_str())
        })
        .collect();
    for name in named.iter().chain(&HOP_BY_HOP) {
        headers.remove(name);
    }
}

impl<S> tower::Layer<S> for Relay {
    type Service = Relayed<S>;

    fn layer(&self, inner: S) -> Relayed<S> {
        Relayed {
            inner,
            relay: self.clone(),
        }
    }
}

#[derive(Clone)]
pub struct Relayed<S> {
    inner: S,
    relay: Relay,
}

impl<S> tower::Service<Request> for Relayed<S>
where
    S: tower::Service<Request, Response = Response>,
    S::Future: Send + 'static,
{
    type Response = Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), S::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, mut request: Request) -> Self::Future {
        let path = request.uri().path();
        if let Some((_, check)) = OWN_HEALTH.iter().find(|(asked, _)| *asked == path) {
            *request.uri_mut() = Uri::from_static(check);
            return Box::pin(self.inner.call(request));
        }
        if path.starts_with(HEALTH) && self.relay.0.ownership.has(health::NAME) {
            if OWN_HEALTH.iter().any(|(_, own)| *own == path) {
                return Box::pin(self.inner.call(request));
            }
            if path == HEALTH {
                *request.uri_mut() = Uri::from_static("/api/health");
            }
        }
        let path = request.uri().path();
        let (query, headers) = (request.uri().query(), request.headers());
        let relay = self.relay.clone();
        let owned = match (relay.0.ownership).decide(request.method(), path, query, headers) {
            Ok(owned) => owned,
            Err(mut left) => {
                if left.route.is_none() && path.starts_with(HEALTH) {
                    let named = format!("/api{path}");
                    let ownership = &relay.0.ownership;
                    let named = ownership.decide(request.method(), &named, query, headers);
                    left = named.err().unwrap_or(left);
                }
                return Box::pin(async move { Ok(relay.pass(request, left).await) });
            }
        };
        let native = relay.0.native.clone();
        let mut again = again(&request);
        if native.is_slow(&owned)
            && let Some(asked) = request.uri().path_and_query()
            && let Ok(asked) = format!("{SLOW}{asked}").parse()
        {
            *request.uri_mut() = asked;
        }
        let page = pages::taken(owned.rule.path, request.headers_mut());
        let matched = Matched {
            native,
            owned,
            page,
        };
        request.extensions_mut().insert(matched);
        let answering = self.inner.call(request);
        Box::pin(async move {
            let mut response = answering.await?;
            let Some(HandedOver {
                body,
                unread,
                kept,
                turn,
            }) = response.extensions_mut().remove()
            else {
                return Ok(response);
            };
            if let Some(body) = body {
                *again.body_mut() = body.into();
            } else if let Some(body) = unread.and_then(|unread| unread.take()) {
                *again.body_mut() = body;
            }
            let why = if turn.is_some() {
                Why::NoRoom
            } else {
                Why::Handler
            };
            let route = Some(owned.rule.path);
            let left = Left {
                route,
                area: None,
                why,
            };
            Ok(match turn {
                Some(turn) => {
                    let forward = async move {
                        let answer = relay.pass(again, left).await;
                        // The room of a body, which has been sent now.
                        drop(kept);
                        answer
                    };
                    in_turn(turn, forward, [IN_TURN_TIMEOUT, TURN_LIMIT]).await
                }
                None => relay.pass(again, left).await,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_plain_http_address_is_an_upstream() {
        for fine in [
            "http://platform-api:8080",
            "http://127.0.0.1:3001/",
            "http://[::1]:3001",
        ] {
            assert!(fine.parse::<Upstream>().is_ok(), "{fine}");
        }
        for refused in [
            "",
            "platform-api:8080",
            "https://platform-api:8080",
            "http://platform-api",
            "http://platform-api:0",
            "http://platform-api:8080/api",
            "http://platform-api:8080/?a=b",
            "http://user:secret@platform-api:8080",
            "http://:8080",
        ] {
            assert_eq!(
                refused.parse::<Upstream>(),
                Err(UpstreamRefused),
                "{refused}"
            );
        }
    }

    #[tokio::test]
    async fn a_turn_lasts_as_long_as_its_answer_is_made_and_then_only_so_long() {
        const TO_BEGIN: Duration = Duration::from_millis(600);
        const TO_TAKE: Duration = Duration::from_millis(50);
        let turns = Arc::new(tokio::sync::Semaphore::new(1));
        let turn = || Arc::new(turns.clone().try_acquire_owned().unwrap());
        let ends = async || {
            let next = turns.clone().acquire_owned();
            drop(tokio::time::timeout(TO_BEGIN * 5, next).await.unwrap());
        };

        // Its caller has left, and it takes longer than one has to take an answer.
        let (made, is_made) = oneshot::channel::<()>();
        let forward = async move {
            let _ = is_made.await;
            Response::new(Body::empty())
        };
        let caller = tokio::spawn(in_turn(turn(), forward, [TO_BEGIN, TO_TAKE]));
        tokio::time::sleep(TO_TAKE).await;
        caller.abort();
        tokio::time::sleep(TO_TAKE * 3).await;
        assert_eq!(turns.available_permits(), 0);
        made.send(()).unwrap();
        ends().await;

        // One that never begins.
        let from = tokio::time::Instant::now();
        let answer = in_turn(turn(), std::future::pending(), [TO_BEGIN, TO_TAKE]).await;
        assert_eq!(answer.status(), StatusCode::BAD_GATEWAY);
        assert!(from.elapsed() >= TO_BEGIN);
        drop(answer);
        ends().await;

        // One that is not taken.
        let forward = async { Response::new(Body::from("made")) };
        let answer = in_turn(turn(), forward, [TO_BEGIN, TO_TAKE]).await;
        assert_eq!(turns.available_permits(), 0);
        ends().await;
        drop(answer);
    }

    #[test]
    fn headers_about_one_connection_stop_here() {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("connection", "keep-alive, X-Per-Hop , content-length, host"),
            ("connection", "x-forwarded-for, x-real-ip"),
            ("connection", "x-second"),
            ("keep-alive", "timeout=5"),
            ("x-per-hop", "1"),
            ("x-second", "1"),
            ("transfer-encoding", "chunked"),
            ("te", "trailers"),
            ("upgrade", "h2c"),
            ("host", "chasesets.test"),
            ("content-length", "12"),
            ("x-forwarded-for", "203.0.113.7"),
            ("x-forwarded-for", "10.0.0.1"),
            ("x-real-ip", "203.0.113.7"),
            ("authorization", "Bearer token"),
        ] {
            headers.append(
                name.parse::<HeaderName>().unwrap(),
                HeaderValue::from_static(value),
            );
        }
        drop_connection_headers(&mut headers);
        let mut left: Vec<_> = headers
            .iter()
            .map(|(name, value)| (name.as_str(), value.to_str().unwrap()))
            .collect();
        left.sort_unstable();
        assert_eq!(
            left,
            [
                ("authorization", "Bearer token"),
                ("content-length", "12"),
                ("host", "chasesets.test"),
                ("x-forwarded-for", "10.0.0.1"),
                ("x-forwarded-for", "203.0.113.7"),
                ("x-real-ip", "203.0.113.7"),
            ]
        );
    }
}
