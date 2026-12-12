//! Detached public similar-items route. Only the host selects the reader and semantic setting.
use std::{cmp::Ordering, convert::Infallible, sync::Arc, time::Duration};

use chase_sets_discovery_similar_items::{ReadError, Request, Select, SimilarRead, read};
use corten::answer::Anonymous;
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, request::Parts};
use corten::json::Raw;
use corten::prelude::get;
use corten::{Api, App, Json, JsonError, Prefix, Public, Route, Routes};

#[path = "../../../../../item-detail/read-model/item-page-backend/http/src/hono_decode.rs"]
mod hono_decode;

#[derive(Route)]
#[route("/api/marketplace")]
struct Marketplace;

#[derive(Route)]
#[route("/api/marketplace/items/{id}/similar")]
struct SimilarItems<'a> {
    id: &'a str,
}

// The detached HTTP contract must not turn a failed lookup into a cacheable
// empty result or a 404. Preserve empty successful reads, but make all port
// errors fatal to the backend's otherwise best-effort ranking operation.
struct HttpRead<R>(R);

impl<R: SimilarRead> SimilarRead for HttpRead<R> {
    async fn rows(&self, select: Select<'_>) -> Result<Vec<serde_json::Value>, ReadError> {
        self.0.rows(select).await.map_err(|_| ReadError::Invalid)
    }
}

pub fn detached_app(
    reader: impl SimilarRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    semantic: bool,
) -> App {
    App::new(Routes::new())
        .api::<Marketplace>(|api| mount_similar_items(api, reader, collate, semantic))
}

pub fn mount_similar_items<P: Prefix>(
    api: Api<P>,
    reader: impl SimilarRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    semantic: bool,
) -> Api<P> {
    let reader = Arc::new(HttpRead(reader));
    let collate = Arc::new(collate);
    api.route::<SimilarItems<'_>>(get(move |input: Input| {
        let reader = reader.clone();
        let collate = collate.clone();
        async move {
            let request = Request {
                reference: input.reference,
                limit: input.limit,
                semantic,
            };
            let reply = read(reader.as_ref(), &request, |a, b| collate(a, b)).await;
            let result = reply.map_err(|_| internal_error()).and_then(wire_reply);
            Public::new(Duration::from_secs(60), result)
                .stale_while_revalidate(Duration::from_secs(300))
        }
    }))
}

fn wire_reply(reply: serde_json::Value) -> Result<Json<Raw>, JsonError> {
    let body = serde_json::to_vec(&reply["body"])
        .ok()
        .and_then(|bytes| Raw::new(bytes).ok())
        .ok_or_else(internal_error)?;
    match reply["status"].as_u64() {
        Some(200) => Ok(Json(body)),
        Some(404) => Err(Json(body).with_status(StatusCode::NOT_FOUND).into()),
        _ => Err(internal_error()),
    }
}

fn internal_error() -> JsonError {
    let body = Raw::new(
        br#"{"error":{"code":"internal_error","message":"Internal server error."}}"#.as_slice(),
    )
    .expect("static JSON error");
    Json(body)
        .with_status(StatusCode::INTERNAL_SERVER_ERROR)
        .into()
}

struct Input {
    reference: String,
    limit: Option<String>,
}

impl Anonymous for Input {}

impl FromRequestParts<()> for Input {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _: &()) -> Result<Self, Self::Rejection> {
        let id = parts
            .uri
            .path()
            .rsplit('/')
            .nth(1)
            .expect("matched item reference");
        Ok(Self {
            reference: hono_decode::decode_segment(id).into_owned(),
            limit: parts.uri.query().and_then(raw_limit),
        })
    }
}

fn raw_limit(query: &str) -> Option<String> {
    // Hono's named query lookup tries literal keys before its encoded-name fallback.
    let pairs = query
        .split('&')
        .map(|s| s.split_once('=').unwrap_or((s, "")));
    let decode = |s: &str| hono_decode::decode_runs(&s.replace('+', " "), false);
    pairs
        .clone()
        .find(|(name, _)| *name == "limit")
        .or_else(|| pairs.into_iter().find(|(name, _)| decode(name) == "limit"))
        .map(|(_, value)| decode(value))
}
