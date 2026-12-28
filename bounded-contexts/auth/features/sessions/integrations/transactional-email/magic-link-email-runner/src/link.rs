//! `buildMagicLinkUrl`: where a sign-in email's link leads. The WHATWG URL
//! parser and form encoding are the `url` crate's.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value};
use url::Url;

const DEFAULT_ORIGIN: &str = "https://chasesets.com";
const DEFAULT_LANDING_PATH: &str = "/sign-in/magic";

/// The link that signs in with `token`, for a request's stored origin, landing
/// path and return path.
pub fn build(token: &str, data: &Map<String, Value>) -> Result<String, Stop> {
    let origin = safe_origin(data.get("origin"))?;
    let path = same_site_path(data.get("landingPath")).unwrap_or(DEFAULT_LANDING_PATH);
    let mut link = Url::parse(&format!("{origin}{}", without_dots(path)))
        .map_err(|_| Stop::Unported("landingPath"))?;
    set_param(&mut link, "token", token);
    if let Some(path) = same_site_path(data.get("returnTo")) {
        set_param(&mut link, "returnTo", path);
    }
    Ok(link.into())
}

/// `safeOrigin`. A host outside plain ASCII stalls: Rust and Node can carry
/// different IDNA tables.
fn safe_origin(value: Option<&Value>) -> Result<String, Stop> {
    let default = || Ok(DEFAULT_ORIGIN.to_owned());
    let Some(Value::String(value)) = value else {
        return default();
    };
    let value = js::trim(value);
    if value.is_empty() {
        return default();
    }
    if !value.is_ascii() || value.contains('%') || value.to_ascii_lowercase().contains("xn--") {
        return Err(Stop::Unported("origin"));
    }
    let Ok(mut url) = Url::parse(value) else {
        return default();
    };
    match url.scheme() {
        "https" => {}
        // An IPv6 host's name has brackets, so the incumbent's `::1` never matches one.
        "http" if matches!(url.host_str(), Some("localhost" | "127.0.0.1")) => {}
        "http" => url
            .set_scheme("https")
            .map_err(|()| Stop::Unported("origin"))?,
        _ => return default(),
    }
    Ok(url.origin().ascii_serialization())
}

/// `getSafeSameSitePath` with `trim`: the trimmed path, or `None` where the
/// incumbent falls back. It also checks that the path keeps the site's origin,
/// which one that begins with a single slash and has no backslash always does.
fn same_site_path(value: Option<&Value>) -> Option<&str> {
    let value = value?.as_str()?;
    if value.contains(|c| matches!(c, '\\' | '\0'..='\u{1f}' | '\u{7f}')) {
        return None;
    }
    let path = js::trim(value);
    (path.starts_with('/') && !path.starts_with("//")).then_some(path)
}

/// The path with its `.` and `..` segments resolved as the URL standard does,
/// ahead of its query and fragment. The `url` crate's own resolution keeps a
/// segment like a Windows drive (`c:`) before a `..` under every scheme, where
/// the standard and Node do so only under `file:`. Anyone may ask for a link
/// with a landing path of their own, so such a path must not stall the group.
fn without_dots(path: &str) -> String {
    let (path, rest) = path.split_at(path.find(['?', '#']).unwrap_or(path.len()));
    let segments: Vec<&str> = path.split('/').skip(1).collect();
    let mut kept: Vec<&str> = Vec::new();
    for (i, segment) in segments.iter().enumerate() {
        let dots = segment.to_ascii_lowercase().replace("%2e", ".");
        match dots.as_str() {
            ".." => drop(kept.pop()),
            "." => {}
            _ => {
                kept.push(segment);
                continue;
            }
        }
        // A path that ends in a dot segment ends in a slash.
        if i + 1 == segments.len() {
            kept.push("");
        }
    }
    format!("/{}{rest}", kept.join("/"))
}
/// `url.searchParams.set`: the first parameter of the name takes the value, any
/// other of the name goes, and the whole query is written again.
fn set_param(url: &mut Url, name: &str, value: &str) {
    let mut params: Vec<(String, String)> = Vec::new();
    let mut found = false;
    for (key, old) in url.query_pairs() {
        if key != name {
            params.push((key.into_owned(), old.into_owned()));
        } else if !found {
            found = true;
            params.push((name.to_owned(), value.to_owned()));
        }
    }
    if !found {
        params.push((name.to_owned(), value.to_owned()));
    }
    url.query_pairs_mut().clear().extend_pairs(params);
}
