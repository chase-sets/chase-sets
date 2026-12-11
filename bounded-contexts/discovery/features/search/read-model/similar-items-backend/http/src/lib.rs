//! Detached public similar-items route. Only the host selects the reader and semantic setting.
use std::{cmp::Ordering, convert::Infallible, sync::Arc, time::Duration};

use chase_sets_discovery_similar_items::{Request, SimilarRead, read};
use corten::answer::Anonymous;
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, request::Parts};
use corten::json::Raw;
use corten::prelude::get;
use corten::{App, Json, JsonError, Public, Route, Routes};
use serde_json::json;

#[path = "../../../../../item-detail/api/hono_decode.rs"]
mod hono_decode;

#[derive(Route)]
#[route("/api/marketplace")]
struct Marketplace;

#[derive(Route)]
#[route("/api/marketplace/items/{id}/similar")]
struct SimilarItems<'a> {
    id: &'a str,
}

pub fn detached_app(
    reader: impl SimilarRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    semantic: bool,
) -> App {
    mount_similar_items(App::new(Routes::new()), reader, collate, semantic)
}

pub fn mount_similar_items(
    app: App,
    reader: impl SimilarRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    semantic: bool,
) -> App {
    let reader = Arc::new(reader);
    let collate = Arc::new(collate);
    app.api::<Marketplace>(|api| {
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
                let result: Result<_, JsonError> = match reply {
                    Ok(reply) if reply["status"] == 200 => Ok(Json(raw(&reply["body"]))),
                    Ok(reply) if reply["status"] == 404 => Err(Json(raw(&reply["body"]))
                        .with_status(StatusCode::NOT_FOUND)
                        .into()),
                    _ => Err(Json(raw(&json!({"error": {
                        "code": "internal_error", "message": "Internal server error."
                    }})))
                    .with_status(StatusCode::INTERNAL_SERVER_ERROR)
                    .into()),
                };
                Public::new(Duration::from_secs(60), result)
                    .stale_while_revalidate(Duration::from_secs(300))
            }
        }))
    })
}

fn raw(value: &serde_json::Value) -> Raw {
    Raw::new(serde_json::to_vec(value).expect("JSON value")).expect("serialized JSON")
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
