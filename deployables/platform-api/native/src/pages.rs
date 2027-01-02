//! Which pages of other sites may ask what agents ask, and what their browsers are told:
//! `createMcpHttpOriginPolicyMiddleware`. Agents send none of this.

use crate::errors;
use chase_sets_api_mounts::{Answer, text_of};
use corten::http::{
    Body, HeaderMap, HeaderName, HeaderValue, Response, StatusCode,
    header::{self, VARY},
};
use serde_json::json;
use url::Url;

const SITE: HeaderName = HeaderName::from_static("sec-fetch-site");
/// Whose pages may ask besides those of the host that is asked.
const OURS: [&str; 2] = ["chasesets.com", "chasesets.test"];
const TOLD: [(HeaderName, &str); 5] = [
    (header::ACCESS_CONTROL_ALLOW_CREDENTIALS, "true"),
    (header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST, OPTIONS"),
    (
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        "Accept, Authorization, Content-Digest, Content-Type, Idempotency-Key, Last-Event-ID, Signature, \
         Signature-Input, UCP-Agent, Mcp-Client-Capabilities, Mcp-Client-Name, Mcp-Client-Version, Mcp-Method, \
         Mcp-Name, MCP-Protocol-Version, Mcp-Session-Id",
    ),
    (
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        "Mcp-Session-Id, WWW-Authenticate",
    ),
    (header::ACCESS_CONTROL_MAX_AGE, "600"),
];

/// The page a request comes from, as its browser says.
#[derive(Clone, Debug)]
pub struct Page {
    origin: Option<String>,
    /// Whether it matters here.
    is_judged: bool,
    /// What was taken off the request.
    sent: Vec<(HeaderName, HeaderValue)>,
}

/// Takes what a browser says of the page off a request whose route has a rule of its own about that, or none.
/// Corten would refuse what a page of another site sends. None for every other route.
pub fn taken(path: &str, headers: &mut HeaderMap) -> Option<Page> {
    let is_below = |root: &str| {
        let rest = path.strip_prefix(root);
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };
    let is_judged = is_below("/mcp") || is_below("/ucp/mcp");
    if !is_judged && !is_below("/ucp/v1") {
        return None;
    }
    let origin = text_of(headers, header::ORIGIN.as_str());
    let mut sent = Vec::new();
    for name in [header::ORIGIN, SITE] {
        sent.extend((headers.get_all(&name).iter()).map(|value| (name.clone(), value.clone())));
        headers.remove(&name);
    }
    Some(Page {
        origin: origin.filter(|origin| !origin.is_empty()),
        is_judged,
        sent,
    })
}

impl Page {
    pub fn is_judged(&self) -> bool {
        self.is_judged && self.origin.is_some()
    }

    /// Puts them back once Corten is past, since a signature may cover them.
    pub fn give_back(&self, headers: &mut HeaderMap) {
        for (name, value) in &self.sent {
            headers.append(name, value.clone());
        }
    }

    /// The origin its browser is told, or the refusal. `own` is the address the caller used.
    pub fn judge(&self, own: Option<&str>) -> Result<Option<HeaderValue>, Response> {
        let Some(origin) = self.origin.as_deref().filter(|_| self.is_judged) else {
            return Ok(None);
        };
        allowed(origin, own).map(Some).ok_or_else(refused)
    }
}

/// `parseOrigin` and `isAllowedOrigin`: the origin as a browser writes it.
fn allowed(origin: &str, own: Option<&str>) -> Option<HeaderValue> {
    let origin = Url::parse(origin).ok()?;
    let is_bare = origin.username().is_empty()
        && origin.password().is_none()
        && origin.path() == "/"
        && origin.query().is_none_or(str::is_empty)
        && origin.fragment().is_none_or(str::is_empty);
    if !is_bare {
        return None;
    }
    let own = own.and_then(|own| Url::parse(own).ok());
    let (theirs, ours) = (host(&origin), own.as_ref().map(host));
    let is_own = own.is_some_and(|own| own.origin() == origin.origin());
    let is_local = is_local(&theirs) && ours.is_some_and(|ours| self::is_local(&ours));
    let is_known = || {
        let below = |site: &&str| {
            let rest = theirs.strip_suffix(*site);
            rest.is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
        };
        origin.scheme() == "https" && OURS.iter().any(below)
    };
    if !is_own && !is_local && !is_known() {
        return None;
    }
    HeaderValue::try_from(origin.origin().ascii_serialization()).ok()
}

/// `normalizedHostname`
fn host(url: &Url) -> String {
    let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    host.strip_suffix('.').map(str::to_owned).unwrap_or(host)
}

/// `isLocalHostName`
fn is_local(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "0.0.0.0" | "[::1]") || host.ends_with(".localhost")
}

fn refused() -> Response {
    let mut response = errors::response(Answer::new(
        StatusCode::FORBIDDEN,
        json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": { "code": -32003, "message": "Invalid Origin header for MCP endpoint." },
        }),
    ));
    varies(response.headers_mut());
    response
}

/// What a browser hears that asks before it sends a page's request.
pub fn asked_before() -> Response {
    let mut response = Response::new(Body::empty());
    *response.status_mut() = StatusCode::NO_CONTENT;
    response
}

/// `applyCorsHeaders`
pub fn allow(headers: &mut HeaderMap, origin: HeaderValue) {
    headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
    for (name, value) in TOLD {
        headers.insert(name, HeaderValue::from_static(value));
    }
    varies(headers);
}

/// `appendVary`
fn varies(headers: &mut HeaderMap) {
    let given = text_of(headers, VARY.as_str()).unwrap_or_default();
    let mut names = given.split(',').map(str::trim);
    if !names.any(|name| name.eq_ignore_ascii_case("origin")) {
        headers.append(VARY, HeaderValue::from_static("Origin"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const POLICY: &str = include_str!("../../../../infrastructure/platform-runtime/mcp-http.ts");

    /// When this changes, carry it over, and then take the hash the failure names.
    #[test]
    fn the_typescript_is_the_one_this_follows() {
        let text = POLICY.replace('\r', "");
        let hash = text.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
        });
        assert_eq!(hash, 0x0580_edf7_0487_23ec, "mcp-http.ts is {hash:#x}");
    }

    fn told(origin: &str, own: Option<&str>) -> Option<String> {
        let told = allowed(origin, own)?;
        Some(told.to_str().unwrap().to_owned())
    }

    #[test]
    fn a_page_of_the_shop_may_ask() {
        let shop = Some("https://api.example");
        for (origin, own, expected) in [
            ("https://api.example", shop, Some("https://api.example")),
            (
                "https://API.example:443/",
                shop,
                Some("https://api.example"),
            ),
            ("http://api.example", shop, None),
            ("https://api.example:8443", shop, None),
            ("https://chasesets.com", shop, Some("https://chasesets.com")),
            (
                "https://a.b.ChaseSets.com.",
                None,
                Some("https://a.b.chasesets.com."),
            ),
            (
                "https://admin.chasesets.test:6181",
                shop,
                Some("https://admin.chasesets.test:6181"),
            ),
            ("http://chasesets.com", shop, None),
            ("https://notchasesets.com", shop, None),
            ("https://chasesets.com.example", shop, None),
            ("http://localhost:3000", shop, None),
            ("http://localhost:3000", None, None),
            (
                "http://localhost:3000",
                Some("http://a.localhost:1"),
                Some("http://localhost:3000"),
            ),
            (
                "http://[::1]:3000",
                Some("http://127.0.0.1"),
                Some("http://[::1]:3000"),
            ),
            (
                "https://chasesets.com",
                Some("http://localhost"),
                Some("https://chasesets.com"),
            ),
        ] {
            assert_eq!(
                told(origin, own).as_deref(),
                expected,
                "{origin} at {own:?}"
            );
        }
    }

    #[test]
    fn what_is_no_origin_may_not() {
        for origin in [
            "null",
            "chasesets.com",
            "https://chasesets.com/cards",
            "https://chasesets.com/?a",
            "https://chasesets.com/#a",
            "https://somebody@chasesets.com",
            "https://chasesets.com, https://chasesets.com",
            "chrome-extension://chasesets.com",
            "\u{e9}",
        ] {
            assert_eq!(
                told(origin, Some("https://chasesets.com")),
                None,
                "{origin}"
            );
        }
    }

    #[test]
    fn only_agents_routes_have_a_rule_of_their_own() {
        let sent = || {
            let mut headers = HeaderMap::new();
            headers.insert(
                header::ORIGIN,
                HeaderValue::from_static("https://a.example"),
            );
            headers.insert(SITE, HeaderValue::from_static("cross-site"));
            headers
        };
        for (path, is_judged) in [
            ("/mcp", Some(true)),
            ("/mcp/tools", Some(true)),
            ("/ucp/mcp", Some(true)),
            ("/ucp/v1", Some(false)),
            ("/ucp/v1/catalog/search", Some(false)),
            ("/ucp/oauth/token", None),
            ("/mcpx", None),
            ("/api/cart", None),
        ] {
            let mut headers = sent();
            let page = taken(path, &mut headers);
            assert_eq!(page.as_ref().map(Page::is_judged), is_judged, "{path}");
            assert_eq!(headers.is_empty(), page.is_some(), "{path}");
            if let Some(page) = page {
                page.give_back(&mut headers);
            }
            assert_eq!(headers, sent(), "{path}");
        }
    }

    #[test]
    fn a_browser_is_told_once_that_the_answer_varies() {
        let mut headers = HeaderMap::new();
        headers.insert(VARY, HeaderValue::from_static("accept-encoding"));
        for _ in 0..2 {
            allow(&mut headers, HeaderValue::from_static("https://a.example"));
            assert_eq!(
                text_of(&headers, "vary").unwrap(),
                "accept-encoding, Origin"
            );
        }
        assert_eq!(headers.keys_len(), 7);
        assert_eq!(headers.get_all(VARY).iter().count(), 2);
    }
}
