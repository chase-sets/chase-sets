//! Detached public item-page route. The host supplies an admitted read,
//! the collation, and the localized messages. No deployable mounts this app.

use std::{cmp::Ordering, convert::Infallible, sync::Arc};

use chase_sets_discovery_item_page::{ItemPageRead, reply::read_public_item_page};
use corten::answer::Anonymous;
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, request::Parts};
use corten::json::Raw;
use corten::prelude::get;
use corten::{Api, App, Json, JsonResponse, Prefix, Route, Routes, ToJson};
#[path = "../../../../api/hono_decode.rs"]
mod hono_decode;
use hono_decode::decode_segment;

#[derive(Route)]
#[route("/api/marketplace")]
struct Marketplace;

#[derive(Route)]
#[route("/api/marketplace/items/{id}")]
struct ItemPage<'a> {
    id: &'a str,
}

pub fn detached_app(
    read: impl ItemPageRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    localize: impl Fn(&'static str) -> String + Send + Sync + 'static,
) -> App {
    mount_item_page(App::new(Routes::new()), read, collate, localize)
}

pub fn mount_item_page(
    app: App,
    read: impl ItemPageRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    localize: impl Fn(&'static str) -> String + Send + Sync + 'static,
) -> App {
    app.api::<Marketplace>(|api| item_page_routes(api, read, collate, localize))
}

pub fn item_page_routes<P: Prefix>(
    api: Api<P>,
    read: impl ItemPageRead + Send + 'static,
    collate: impl Fn(&str, &str) -> Ordering + Send + Sync + 'static,
    localize: impl Fn(&'static str) -> String + Send + Sync + 'static,
) -> Api<P> {
    let read = Arc::new(read);
    let collate = Arc::new(collate);
    let localize = Arc::new(localize);
    api.route::<ItemPage<'_>>(get(move |input: ReadInput| {
        let read = read.clone();
        let collate = collate.clone();
        let localize = localize.clone();
        async move {
            let reply = read_public_item_page(read.as_ref(), &input.0, |a, b| collate(a, b)).await;
            let Ok(reply) = reply else {
                return internal_error();
            };
            // The core has only 200 and 404; avoid a second routing decision.
            let status = StatusCode::from_u16(reply.status()).expect("item page response status");
            let encoded = reply
                .into_json(|key| localize(key))
                .and_then(|body| serde_json::to_vec(&body));
            match encoded.ok().and_then(|bytes| Raw::new(bytes).ok()) {
                Some(body) => Json(body).with_status(status),
                None => internal_error(),
            }
        }
    }))
}

#[derive(ToJson)]
struct ErrorBody {
    error: ErrorDetail,
}

#[derive(ToJson)]
struct ErrorDetail {
    code: &'static str,
    message: &'static str,
}

fn internal_error() -> JsonResponse {
    // Never send an underlying database or row error to an anonymous caller.
    Json(ErrorBody {
        error: ErrorDetail {
            code: "internal_error",
            message: "Internal server error.",
        },
    })
    .with_status(StatusCode::INTERNAL_SERVER_ERROR)
}

struct ReadInput(String);

impl Anonymous for ReadInput {}

impl FromRequestParts<()> for ReadInput {
    type Rejection = Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &()) -> Result<Self, Self::Rejection> {
        // The typed route has matched one segment. Read Hono's parameter value,
        // without treating a plus as a query-space or refusing malformed escapes.
        let raw = parts.uri.path().rsplit('/').next().unwrap_or_default();
        Ok(Self(decode_segment(raw).into_owned()))
    }
}
