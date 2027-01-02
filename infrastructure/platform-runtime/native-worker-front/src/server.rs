//! The worker's HTTP server, which the kubelet, operators and release scripts ask, and the order in
//! which the process stops: it answers until its work has ended, and is not ready meanwhile.

use crate::{Board, Worker, status};
use bytes::Bytes;
use futures_util::stream::{FuturesUnordered, StreamExt};
use http_body_util::Full;
use hyper::{
    Method, Request, Response, StatusCode, header::CONTENT_TYPE, server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::{TokioIo, TokioTimer};
use serde_json::Value;
use std::{cell::Cell, convert::Infallible, future::Future, io, pin::pin, time::Duration};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::watch,
    time::{Instant, sleep, timeout},
};

/// How long a client may take to say what it asks.
const HEADERS: Duration = Duration::from_secs(10);
/// As many as are served at once. Others wait to be accepted.
const CONNECTIONS: usize = 64;
/// After an accept that failed, as when the process has no file left.
const REFUSED: Duration = Duration::from_millis(100);

/// What the server tells of its own end, for the worker's log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Told {
    DrainStarted {
        requests: usize,
    },
    /// Requests were still open when the time for them was over.
    TimedOut {
        requests: usize,
    },
    Stopped {
        after: Duration,
    },
}

pub struct Server<'a, W, B> {
    pub worker: &'a W,
    pub board: &'a B,
    /// How long open requests may take once the work has ended.
    pub grace: Duration,
}

impl<W: Worker, B: Board> Server<'_, W, B> {
    /// Serves until `stop`, then until `drain` has ended, then closes. `drain` is where the host ends
    /// its work.
    pub async fn run(
        &self,
        listener: TcpListener,
        stop: impl Future<Output = ()>,
        drain: impl Future<Output = ()>,
        tell: impl Fn(Told),
    ) {
        let asked = Asked::default();
        let (close, closing) = watch::channel(false);
        let mut open = FuturesUnordered::new();
        let mut stop = pin!(stop);
        let mut drain = pin!(drain);
        let mut began = None;
        loop {
            tokio::select! {
                biased;
                () = &mut stop, if began.is_none() => {
                    began = Some(Instant::now());
                    asked.is_draining.set(true);
                    tell(Told::DrainStarted { requests: asked.open.get() });
                }
                () = &mut drain, if began.is_some() => break,
                Some(()) = open.next(), if !open.is_empty() => {}
                accepted = accept(&listener), if open.len() < CONNECTIONS => {
                    if let Some(stream) = accepted {
                        open.push(self.connection(stream, &asked, closing.clone()));
                    }
                }
            }
        }
        drop(listener);
        let _ = close.send(true);
        let ended = timeout(self.grace, async { while open.next().await.is_some() {} }).await;
        if ended.is_err() {
            tell(Told::TimedOut {
                requests: asked.open.get(),
            });
        }
        drop(open);
        let after = began.map(|at| at.elapsed()).unwrap_or_default();
        tell(Told::Stopped { after });
    }

    async fn connection(
        &self,
        stream: TcpStream,
        asked: &Asked,
        mut closing: watch::Receiver<bool>,
    ) {
        let service = service_fn(async |request| {
            let _open = asked.one();
            Ok::<_, Infallible>(self.answer(&request, asked.is_draining.get()).await)
        });
        let mut connection = pin!(
            http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(HEADERS)
                .serve_connection(TokioIo::new(stream), service)
        );
        // A client that went away, or said what is no request, is no failure of the worker.
        tokio::select! {
            _ = connection.as_mut() => return,
            _ = closing.wait_for(|closing| *closing) => {}
        }
        connection.as_mut().graceful_shutdown();
        let _ = connection.await;
    }

    async fn answer<T>(&self, request: &Request<T>, is_draining: bool) -> Response<Full<Bytes>> {
        if !matches!(*request.method(), Method::GET | Method::HEAD) {
            return text(StatusCode::NOT_FOUND, "404 Not Found");
        }
        let told = match request.uri().path() {
            "/health/live" => Ok(serde_json::json!({ "status": "ok" })),
            "/health/ready" => {
                let unready = if is_draining {
                    Some(status::draining())
                } else {
                    status::unready(self.worker.unverified())
                };
                if let Some(unready) = unready {
                    return json(StatusCode::SERVICE_UNAVAILABLE, &unready);
                }
                let alive = self.board.is_alive().await;
                alive.map(|()| serde_json::json!({ "status": "ok" }))
            }
            "/internal/workers/status" => status::told(self.worker, self.board).await,
            "/internal/workers/hot-lag-evidence" => status::hot_lag(self.worker, self.board).await,
            _ => return text(StatusCode::NOT_FOUND, "404 Not Found"),
        };
        match told {
            Ok(told) => json(StatusCode::OK, &told),
            // The reason can name a database, so it stays here.
            Err(_) => text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error"),
        }
    }
}

/// None after one that failed, once it is worth another try.
async fn accept(listener: &TcpListener) -> Option<TcpStream> {
    match listener.accept().await {
        Ok((stream, _)) => Some(stream),
        Err(error) if is_of_the_client(&error) => None,
        Err(_) => {
            sleep(REFUSED).await;
            None
        }
    }
}

fn is_of_the_client(error: &io::Error) -> bool {
    use io::ErrorKind::{ConnectionAborted, ConnectionRefused, ConnectionReset};
    matches!(
        error.kind(),
        ConnectionAborted | ConnectionRefused | ConnectionReset
    )
}

/// The requests that are not answered yet, and whether the process stops.
#[derive(Default)]
struct Asked {
    open: Cell<usize>,
    is_draining: Cell<bool>,
}

impl Asked {
    fn one(&self) -> One<'_> {
        self.open.set(self.open.get() + 1);
        One(self)
    }
}

struct One<'a>(&'a Asked);

impl Drop for One<'_> {
    fn drop(&mut self) {
        self.0.open.set(self.0.open.get() - 1);
    }
}

fn json(status: StatusCode, told: &Value) -> Response<Full<Bytes>> {
    response(status, "application/json", told.to_string().into())
}

fn text(status: StatusCode, told: &'static str) -> Response<Full<Bytes>> {
    response(
        status,
        "text/plain; charset=UTF-8",
        Bytes::from_static(told.as_bytes()),
    )
}

fn response(status: StatusCode, kind: &'static str, body: Bytes) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::new(body));
    *response.status_mut() = status;
    let kind = hyper::header::HeaderValue::from_static(kind);
    response.headers_mut().insert(CONTENT_TYPE, kind);
    response
}
