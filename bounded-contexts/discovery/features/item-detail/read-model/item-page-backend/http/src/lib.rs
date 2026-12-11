//! Detached public item-page route. The host supplies an admitted read,
//! the collation, and the localized messages.

use std::{borrow::Cow, cmp::Ordering, convert::Infallible, sync::Arc};

use chase_sets_discovery_item_page::{ItemPageRead, reply::read_public_item_page};
use corten::answer::Anonymous;
use corten::extract::FromRequestParts;
use corten::http::{StatusCode, request::Parts};
use corten::json::Raw;
use corten::prelude::get;
use corten::{App, Json, JsonResponse, Route, Routes, ToJson};
use percent_encoding::percent_decode_str;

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
    let read = Arc::new(read);
    let collate = Arc::new(collate);
    let localize = Arc::new(localize);
    app.api::<Marketplace>(|api| {
        api.route::<ItemPage<'_>>(get(move |input: ReadInput| {
            let read = read.clone();
            let collate = collate.clone();
            let localize = localize.clone();
            async move {
                let reply =
                    read_public_item_page(read.as_ref(), &input.0, |a, b| collate(a, b)).await;
                let Ok(reply) = reply else {
                    return internal_error();
                };
                // The core has only 200 and 404; avoid a second routing decision.
                let status =
                    StatusCode::from_u16(reply.status()).expect("item page response status");
                let encoded = reply
                    .into_json(|key| localize(key))
                    .and_then(|body| serde_json::to_vec(&body));
                match encoded.ok().and_then(|bytes| Raw::new(bytes).ok()) {
                    Some(body) => Json(body).with_status(status),
                    None => internal_error(),
                }
            }
        }))
    })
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

// Hono protects encoded percent signs before decoding the route path (where
// reserved delimiters stay encoded), then decodes the matched parameter.
fn decode_segment(value: &str) -> Cow<'_, str> {
    if !value.contains('%') {
        return Cow::Borrowed(value);
    }
    let protected = value.replace("%25", "%2525");
    Cow::Owned(decode_runs(&decode_runs(&protected, true), false))
}

// Both incumbent passes fall back to contiguous %HH runs if a complete
// decode fails. Each run is valid UTF-8 in full or stays escaped in full.
fn decode_runs(value: &str, preserve_reserved: bool) -> String {
    let mut out = Vec::with_capacity(value.len());
    let mut remaining = value;
    while let Some(start) = remaining.find('%') {
        out.extend_from_slice(&remaining.as_bytes()[..start]);
        remaining = &remaining[start..];
        let mut end = 0;
        while let Some([b'%', a, b]) = remaining.as_bytes().get(end..end + 3) {
            if !a.is_ascii_hexdigit() || !b.is_ascii_hexdigit() {
                break;
            }
            end += 3;
        }
        if end == 0 {
            out.push(b'%');
            remaining = &remaining[1..];
        } else {
            let run = &remaining[..end];
            match percent_decode_str(run).decode_utf8() {
                Ok(decoded) if preserve_reserved => {
                    for (escape, byte) in run.as_bytes().chunks_exact(3).zip(decoded.bytes()) {
                        if b";/?:@&=+$,#".contains(&byte) {
                            out.extend_from_slice(escape);
                        } else {
                            out.push(byte);
                        }
                    }
                }
                Ok(decoded) => out.extend_from_slice(decoded.as_bytes()),
                Err(_) => out.extend_from_slice(run.as_bytes()),
            }
            remaining = &remaining[end..];
        }
    }
    out.extend_from_slice(remaining.as_bytes());
    // The only replacements inside decoded UTF-8 runs are ASCII delimiters.
    String::from_utf8(out).expect("decoded path is UTF-8")
}
