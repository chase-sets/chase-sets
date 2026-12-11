//! Fixture-only streaming mount. A real host supplies lease and wake authority.

use super::Fixture;
use catalog_observation_bulk_review_corten::{BulkJobAccess, BulkJobReads};
use catalog_observation_bulk_review_status::read::Read;
use catalog_observation_bulk_review_stream::{ObservationReplay, ObservationReplayIo};
use chase_sets_durable_job_stream::{ReadEventPage, StoredJobEvent};
use corten::answer::{AnyInputs, Format, NotAFeed};
use corten::http::{Body, Bytes, HeaderMap, IntoResponse, Response, StatusCode, Uri};
use corten::prelude::get;
use corten::{Answer, AnyAnswer, App, Media, Params, Route, Routes};
use serde_json::{Value, json};
use std::io;
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

const MEDIA: &str = "text/event-stream; charset=utf-8";

#[derive(Route)]
#[route("/api/catalog/source-observations/bulk-jobs")]
struct BulkJobs;

#[derive(Route)]
#[route("/api/catalog/source-observations/bulk-jobs/{job_id}/events")]
struct Events {
    job_id: String,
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

pub(super) fn app(fixture: Fixture) -> App {
    App::new(Routes::new()).api::<BulkJobs>(|api| {
        api.route::<Events>(get(
            move |at: Params<Events>, access: BulkJobAccess, uri: Uri, headers: HeaderMap| {
                open(fixture.clone(), at.job_id.clone(), access, uri, headers)
            },
        ))
    })
}

async fn open(
    fixture: Fixture,
    job_id: String,
    access: BulkJobAccess,
    uri: Uri,
    headers: HeaderMap,
) -> WireAnswer {
    let last_event_id = headers
        .get("last-event-id")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let cursor = form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
        .find_map(|(name, value)| (name == "cursor").then(|| value.into_owned()));
    let (ready, admitted) = oneshot::channel();
    let (sender, mut receiver) = mpsc::channel::<Result<Bytes, io::Error>>(1);
    // The example runs on a LocalSet. This fixture does not establish that
    // the replay future can move between production executor threads.
    tokio::task::spawn_local(async move {
        let owner = match access.read_owner() {
            Ok(owner) => owner,
            Err(response) => {
                let _ = ready.send(Err(response.into_response()));
                return;
            }
        };
        let mut session = Session {
            fixture,
            body: sender.clone(),
        };
        let stream = match ObservationReplay::admit(owner, &job_id, &mut session).await {
            Ok(Some(stream)) => stream,
            Ok(None) => {
                let _ = ready.send(Err(error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "Bulk job was not found.",
                )));
                return;
            }
            Err(_) => {
                let _ = ready.send(Err(internal()));
                return;
            }
        };
        if ready.send(Ok(())).is_err() {
            return;
        }
        let start = Instant::now();
        let outcome = tokio::select! {
            () = sender.closed() => None,
            result = stream.pump(
                &mut session, last_event_id.as_deref(), cursor.as_deref(),
                || start.elapsed().as_millis() as u64,
                |frame| {
                    let sender = sender.clone();
                    async move { sender.send(Ok(Bytes::from(frame))).await.map_err(|_| read_error()) }
                },
            ) => Some(result),
        };
        if outcome.is_some_and(|result| result.is_err()) {
            let _ = sender.send(Err(read_error())).await;
        }
    });
    match admitted.await {
        Ok(Ok(())) => {
            let chunks = futures_util::stream::poll_fn(move |cx| receiver.poll_recv(cx));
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
        Err(_) => WireAnswer(internal()),
    }
}

fn internal() -> Response {
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        "Internal server error.",
    )
}

fn error(status: StatusCode, code: &str, message: &str) -> Response {
    Response::builder()
        .status(status)
        .header("content-type", "application/json")
        .body(Body::from(
            json!({ "error": { "code": code, "message": message } }).to_string(),
        ))
        .expect("fixed error response")
}

fn read_error() -> io::Error {
    io::Error::other("Synthetic Catalog stream refused.")
}

struct Session {
    fixture: Fixture,
    body: mpsc::Sender<Result<Bytes, io::Error>>,
}

impl ReadEventPage for Session {
    type Snapshot = Value;
    type Error = io::Error;

    async fn select_event_page(
        &mut self,
        sql: &str,
        job_id: &str,
        after: i32,
    ) -> Result<Vec<StoredJobEvent<Value>>, io::Error> {
        self.fixture
            .rows(sql, vec![json!(job_id), json!(after)])
            .map_err(|_| read_error())?
            .into_iter()
            .map(|row| {
                Ok(StoredJobEvent {
                    sequence: i32::try_from(row["sequence"].as_i64().ok_or_else(read_error)?)
                        .map_err(|_| read_error())?,
                    event_name: row["event_name"].as_str().ok_or_else(read_error)?.into(),
                    created_at: row["created_at"].as_str().ok_or_else(read_error)?.into(),
                    snapshot: row.get("snapshot").ok_or_else(read_error)?.clone(),
                })
            })
            .collect()
    }
}

impl ObservationReplayIo for Session {
    async fn select_current(&mut self, read: &Read) -> Result<Option<Value>, io::Error> {
        let rows = self.fixture.read(read).await.map_err(|_| read_error())?;
        Ok(rows.into_iter().next())
    }

    fn cancelled(&self) -> bool {
        self.body.is_closed()
    }

    async fn wait_for_job(&mut self, _: &str, _: Duration) -> Result<(), io::Error> {
        // These fixtures must finish through stored events or a terminal current row.
        Err(read_error())
    }
}
