//! The session both web hosts sign in (the `chase_sets_session` cookie, resolved by
//! `GET /api/auth/session`) and the color mode the user chose (`chase_sets_color_mode`).
use corten::{
    ClientIp, Req, Signal,
    http::{HeaderMap, HeaderValue, IntoResponse, Request, Response, header, request::Parts, uri::PathAndQuery},
    middleware::{Middleware, Next},
    security::cookie,
};

mod preferences;
pub use preferences::Presentation;
#[cfg(feature = "web-ui")]
pub(crate) use preferences::ReducedMotion;
pub(crate) use preferences::SessionPreferences;

pub const SESSION_COOKIE: &str = "chase_sets_session";
const COLOR_MODE_COOKIE: &str = "chase_sets_color_mode";

/// The color mode the user chose.
#[derive(Clone, Copy, Debug, Default, Hash, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ColorMode {
    #[default]
    System,
    Light,
    Dark,
}

impl ColorMode {
    pub const VISITOR_DEFAULT: Self = Self::Dark;

    // Keep the account fallback aligned with Identity: no event can also mean a prior System choice.
    pub fn from_headers(headers: &HeaderMap) -> Self {
        Self::choice(headers).unwrap_or_default()
    }

    fn visitor(headers: &HeaderMap) -> Self {
        Self::choice(headers).unwrap_or(Self::VISITOR_DEFAULT)
    }

    pub(crate) fn choice(headers: &HeaderMap) -> Option<Self> {
        cookie::get(headers, COLOR_MODE_COOKIE).and_then(Self::parse)
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "light" => Some(Self::Light),
            "dark" => Some(Self::Dark),
            "system" => Some(Self::System),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        self.theme().unwrap_or("system")
    }

    pub fn preference_cookie(self, proto: &str) -> cookie::SetCookie {
        let choice = cookie::SetCookie::new(COLOR_MODE_COOKIE, self.as_str()).max_age(400 * 24 * 60 * 60);
        if proto == "http" { choice.insecure() } else { choice }
    }

    /// The visitor's choice, which [`Appearance`] provides, for a page or an error page. Reading it
    /// makes the answer private. A write another site sent is refused before the middleware runs, so
    /// its error page draws the default.
    pub fn of(req: &Req) -> Self {
        req.provided().unwrap_or(Self::VISITOR_DEFAULT)
    }

    /// `data-theme` on `<html>`; `None` follows the system.
    pub fn theme(self) -> Option<&'static str> {
        match self {
            ColorMode::System => None,
            ColorMode::Light => Some("light"),
            ColorMode::Dark => Some("dark"),
        }
    }
}

/// The address asked for with its query, which `Req::path` leaves out.
#[derive(Clone)]
struct Address(PathAndQuery);

/// The account's time zone, when this request is the one that read it from Identity.
#[derive(Clone)]
struct FreshZone(String);

/// Whether the request read or wrote. An error page asks here, not a `Method` argument: Corten draws
/// it for a rebuilt request, which says `GET` for a failed write too.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Asked {
    Read,
    Write,
}

impl Asked {
    /// Loading the address again repeats nothing. Not known is not safe.
    pub fn repeatable(req: &Req) -> bool {
        req.provided() == Some(Asked::Read)
    }
}

/// Provides what a page draws from the request itself: the visitor's color mode, whether they read
/// or wrote, and the address to come back to. Keeps every page in one layout ([`Self::one_layout`]).
#[derive(Clone, Copy)]
pub struct Appearance;

impl Appearance {
    /// Reads the visitor's address for every page and every write. Corten keys a page's layout by
    /// it once a handler takes `ClientIp` (`corten-shell`), and its runtime reloads instead of
    /// drawing an answer whose key is not the page's own. Writes take the address for the API's
    /// limits, so a write that answered a page which had not read it lost its result to the reload
    /// (corten-run/corten#3810).
    ///
    /// A request that names no HTML in `Accept` is left alone, so a file (`robots.txt`, the favicon)
    /// and the offline page the service worker keeps stay the same for everyone. Opened as a page,
    /// they are answered as private.
    #[allow(clippy::result_large_err)]
    fn one_layout(req: &mut Request) -> Result<(), Response> {
        let headers = req.headers();
        let html = |accept: &HeaderValue| accept.to_str().is_ok_and(|types| types.contains("text/html"));
        let page = headers.contains_key("corten") || headers.get_all(header::ACCEPT).iter().any(html);
        if page || !req.method().is_safe() {
            ClientIp::of(req).map_err(IntoResponse::into_response)?;
        }
        Ok(())
    }

    // Only the document that actually read Identity can reuse the time zone for a seller form.
    // Later visits must not draw a date using a stale zone from the display cache.
    fn remember_zone(parts: &Parts, zone: String) {
        if let Some(signal) = parts.extensions.get::<Signal>() {
            signal.provide(FreshZone(zone));
        }
    }

    pub fn fresh_zone(req: &Req) -> Option<String> {
        req.provided().map(|FreshZone(zone)| zone)
    }

    pub fn return_to(req: &Req) -> String {
        req.provided().map(|Address(address)| address.to_string()).unwrap_or_default()
    }
}

impl Middleware for Appearance {
    async fn call(&self, mut req: Request, next: impl Next) -> Response {
        if let Err(refused) = Self::one_layout(&mut req) {
            return refused;
        }
        if let Some(signal) = req.extensions().get::<Signal>() {
            signal.provide(ColorMode::visitor(req.headers()));
            signal.provide(if req.method().is_safe() { Asked::Read } else { Asked::Write });
            if let Some(address) = req.uri().path_and_query() {
                signal.provide(Address(address.clone()));
            }
        }
        next.run(req).await
    }
}

/// What the session lookup forwards, owned so an `Identify` lookup's future can keep it: the cookies,
/// the host and a [`bearer`] session token, or `None` with neither a session cookie nor a token (no
/// lookup, no one signed in).
pub fn forwarded(headers: &HeaderMap) -> Option<HeaderMap> {
    forwarded_for(headers, &[SESSION_COOKIE])
}

/// [`forwarded`], for a lookup any of `cookies` starts: marketplace's actor is a guest checkout's
/// when the request has its cookie and no session (`resolveActorFromRequest`).
pub fn forwarded_for(headers: &HeaderMap, cookies: &[&str]) -> Option<HeaderMap> {
    let token = bearer(headers);
    if token.is_none() {
        cookies.iter().find_map(|name| cookie::get(headers, name))?;
    }
    let mut forward = HeaderMap::new();
    for name in [header::COOKIE, header::HOST] {
        if let Some(value) = headers.get(&name) {
            forward.insert(name, value.clone());
        }
    }
    if let Some(token) = token {
        forward.insert(header::AUTHORIZATION, token.clone());
    }
    Some(forward)
}

/// The request's `Authorization: Bearer` session token, which the React hosts and the API take
/// in place of the session cookie (`readAuthSessionToken`: the cookie first, then the token). The
/// apps forward it to the API with the cookies; any other scheme, or more than one
/// `Authorization` line, is not forwarded.
pub fn bearer(headers: &HeaderMap) -> Option<&HeaderValue> {
    let mut lines = headers.get_all(header::AUTHORIZATION).iter();
    let only = match (lines.next(), lines.next()) {
        (Some(value), None) => Some(value),
        _ => None,
    };
    only.filter(|value| {
        value.to_str().is_ok_and(|text| text.strip_prefix("Bearer ").is_some_and(|token| !token.trim().is_empty()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(header::HeaderName, &str)]) -> HeaderMap {
        pairs.iter().map(|(name, value)| (name.clone(), value.parse().unwrap())).collect()
    }

    #[test]
    fn a_bearer_token_is_looked_up_like_the_session_cookie_and_forwarded() {
        let token = headers(&[(header::AUTHORIZATION, "Bearer tok_1"), (header::HOST, "admin.example")]);
        let forward = forwarded(&token).expect("a token is a session to look up");
        assert_eq!(forward.get(header::AUTHORIZATION).unwrap(), "Bearer tok_1");
        assert_eq!(forward.get(header::HOST).unwrap(), "admin.example");

        let both = headers(&[(header::COOKIE, "chase_sets_session=ses_1"), (header::AUTHORIZATION, "Bearer tok_1")]);
        let forward = forwarded(&both).unwrap();
        assert_eq!(forward.get(header::COOKIE).unwrap(), "chase_sets_session=ses_1", "the API reads the cookie first");
        assert_eq!(forward.get(header::AUTHORIZATION).unwrap(), "Bearer tok_1");
    }

    #[test]
    fn visitors_start_dark_but_an_account_without_a_cookie_keeps_its_historical_fallback() {
        assert_eq!(ColorMode::visitor(&HeaderMap::new()).theme(), Some("dark"));
        assert_eq!(ColorMode::from_headers(&HeaderMap::new()), ColorMode::System);
        for (value, theme) in
            [("dark", Some("dark")), ("light", Some("light")), ("system", None), ("", Some("dark")), ("invalid", Some("dark"))]
        {
            let cookie = format!("chase_sets_color_mode={value}");
            let request = headers(&[(header::COOKIE, &cookie)]);
            assert_eq!(ColorMode::visitor(&request).theme(), theme);
            assert_eq!(ColorMode::from_headers(&request), ColorMode::parse(value).unwrap_or(ColorMode::System));
            assert!(forwarded(&request).is_none());
        }
    }

    #[test]
    fn no_session_cookie_and_no_bearer_token_is_no_one() {
        assert!(forwarded(&headers(&[(header::AUTHORIZATION, "Basic dXNlcjpwYXNz")])).is_none());
        assert!(forwarded(&headers(&[(header::AUTHORIZATION, "Bearer  ")])).is_none());
        assert!(forwarded(&headers(&[(header::COOKIE, "chase_sets_color_mode=dark")])).is_none());
        let mut twice = headers(&[(header::AUTHORIZATION, "Bearer tok_1")]);
        twice.append(header::AUTHORIZATION, "Bearer tok_2".parse().unwrap());
        assert!(forwarded(&twice).is_none(), "two Authorization lines are no token");
        let cookie = forwarded(&headers(&[(header::COOKIE, "chase_sets_session=ses_1")])).unwrap();
        assert!(cookie.get(header::AUTHORIZATION).is_none());
    }
}
