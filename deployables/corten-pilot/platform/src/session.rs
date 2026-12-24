//! The session both web hosts sign in (the `chase_sets_session` cookie, resolved by
//! `GET /api/auth/session`) and the color mode the user chose (`chase_sets_color_mode`).
use corten::{
    Req, Signal,
    http::{HeaderMap, HeaderValue, Request, Response, header, uri::PathAndQuery},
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

    pub fn current() -> Self {
        APPEARANCE.try_with(|(choice, _)| *choice).unwrap_or(Self::VISITOR_DEFAULT)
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

// Req has no headers, and a deferred layout read cannot set attributes on <html> (workarounds/open/corten-3481.md).
// Scope the choice to the request future, never the thread or the shared app state.
tokio::task_local! {
    static APPEARANCE: (ColorMode, Option<PathAndQuery>);
    static FRESH_ZONE: std::cell::OnceCell<String>;
}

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

#[derive(Clone, Copy)]
pub struct Appearance;

impl Appearance {
    // Only the document that actually read Identity can reuse the time zone for a seller form.
    // Later visits must not draw a date using a stale zone from the display cache.
    fn remember_zone(zone: String) {
        let _ = FRESH_ZONE.try_with(|fresh| fresh.set(zone));
    }

    pub fn fresh_zone() -> Option<String> {
        FRESH_ZONE.try_with(|fresh| fresh.get().cloned()).ok().flatten()
    }

    /// Corten can render a failure outside the matched route's middleware, including a 404.
    pub fn error_page<T>(headers: &HeaderMap, render: impl FnOnce() -> T) -> T {
        APPEARANCE.sync_scope((ColorMode::visitor(headers), None), render)
    }

    pub fn return_to() -> String {
        APPEARANCE.try_with(|(_, path)| path.as_ref().map(ToString::to_string)).ok().flatten().unwrap_or_default()
    }
}

impl Middleware for Appearance {
    async fn call(&self, req: Request, next: impl Next) -> Response {
        let choice = ColorMode::visitor(req.headers());
        let path = req.uri().path_and_query().cloned();
        if let Some(signal) = req.extensions().get::<Signal>() {
            signal.provide(if req.method().is_safe() { Asked::Read } else { Asked::Write });
        }
        let mut response = APPEARANCE.scope((choice, path), FRESH_ZONE.scope(Default::default(), next.run(req))).await;
        if response.headers().get(header::CONTENT_TYPE).is_some_and(|value| value.as_bytes().starts_with(b"text/html")) {
            response.headers_mut().append(header::VARY, HeaderValue::from_static("cookie"));
        }
        response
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
