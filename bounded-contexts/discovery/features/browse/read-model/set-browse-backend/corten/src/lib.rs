//! Detached HTTP read. The host supplies request-scoped read capabilities
//! after its existing actor and freshness checks.

use chase_sets_discovery_set_browse::{SetBrowseReads, SetPage, browse_set};
use corten::http::{StatusCode, Uri};
use corten::prelude::get;
use corten::{App, Json, JsonResponse, Route, Routes, ToJson};
use percent_encoding::percent_decode_str;
use serde_json::Value;
use std::borrow::Cow;
use std::sync::Arc;

#[derive(Route)]
#[route("/api/marketplace/sets")]
struct BrowseSets;

#[derive(Route)]
#[route("/api/marketplace/sets/{slug}")]
struct BrowseSet {
    slug: String,
}

#[derive(ToJson)]
#[serde(transparent)]
struct SetDocument(SetPage<Value>);

#[derive(ToJson)]
struct ErrorDocument {
    error: ErrorDetail,
}

#[derive(ToJson)]
struct ErrorDetail {
    code: &'static str,
    message: &'static str,
}

fn error(status: StatusCode, code: &'static str, message: &'static str) -> JsonResponse {
    Json(ErrorDocument {
        error: ErrorDetail { code, message },
    })
    .with_status(status)
}

/// Builds a fresh reader for every matched request.
/// Does not open a pool, install a listener or mount routes into a deployable.
pub fn set_browse_app<R>(reads: impl Fn() -> R + Send + Sync + 'static) -> App
where
    R: SetBrowseReads<Item = Value> + Send + 'static,
{
    let reads = Arc::new(reads);
    App::new(Routes::new()).api::<BrowseSets>(|api| {
        api.route::<BrowseSet>(get(move |uri: Uri| {
            let reads = Arc::clone(&reads);
            async move {
                let slug = decode_slug(uri.path().rsplit('/').next().unwrap_or_default());
                let edition = edition(uri.query().unwrap_or_default());
                match browse_set(&mut reads(), &slug, edition.as_deref()).await {
                    Ok(Some(page)) => Json(SetDocument(page)).into(),
                    Ok(None) => error(StatusCode::NOT_FOUND, "not_found", "Set not found."),
                    Err(_) => error(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        "internal_error",
                        "Internal server error.",
                    ),
                }
            }
        }))
    })
}

/// The edition a page is asked of, which is none when it is left empty.
fn edition(query: &str) -> Option<String> {
    let pairs = query.split('&');
    let mut pairs = pairs.map(|pair| pair.split_once('=').unwrap_or((pair, "")));
    let (_, edition) = pairs.find(|(name, _)| decode_slug(name) == "edition")?;
    (!edition.is_empty()).then(|| decode_slug(edition).into_owned())
}

// Decode complete escape runs once, keeping an invalid UTF-8 run intact.
// Select the component first so an encoded slash never changes the route.
fn decode_slug(raw: &str) -> Cow<'_, str> {
    let bytes = raw.as_bytes();
    let escape = |i| {
        matches!(bytes.get(i..i + 3), Some([b'%', hi, lo])
            if hi.is_ascii_hexdigit() && lo.is_ascii_hexdigit())
    };
    let (mut end, mut rest) = (0, 0);
    let mut slug = String::new();
    while end < bytes.len() {
        if !escape(end) {
            end += 1;
            continue;
        }
        slug.push_str(&raw[rest..end]);
        let start = end;
        while escape(end) {
            end += 3;
        }
        let run = &raw[start..end];
        slug.push_str(
            &percent_decode_str(run)
                .decode_utf8()
                .unwrap_or(Cow::Borrowed(run)),
        );
        rest = end;
    }
    if rest == 0 {
        Cow::Borrowed(raw)
    } else {
        slug.push_str(&raw[rest..]);
        Cow::Owned(slug)
    }
}

#[cfg(test)]
mod tests;
