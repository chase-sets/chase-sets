//! The two headers that can name an actor, read as the TypeScript API reads them.

use chase_sets_projection_runner::js;
use http::{HeaderMap, HeaderName, HeaderValue, header};

const SESSION_COOKIE: &str = "chase_sets_session";
const GUEST_COOKIE: &str = "chase_sets_guest_checkout";

/// What a request presents. Each header is one text: repeated `Authorization` headers joined by
/// `", "`, repeated `Cookie` headers by `"; "`, and each byte the character of the same number.
#[derive(Clone, Default)]
pub struct Credentials {
    pub cookie: Option<String>,
    pub authorization: Option<String>,
}

impl Credentials {
    /// The two headers as Node's server hands them on.
    pub fn of(headers: &HeaderMap) -> Self {
        let joined = |name: HeaderName, by: &str| {
            let mut values = headers.get_all(name).iter().peekable();
            values.peek()?;
            let latin1 = |value: &HeaderValue| -> String {
                let bytes = value.as_bytes().iter();
                bytes.map(|byte| char::from(*byte)).collect()
            };
            Some(values.map(latin1).collect::<Vec<_>>().join(by))
        };
        Self {
            cookie: joined(header::COOKIE, "; "),
            authorization: joined(header::AUTHORIZATION, ", "),
        }
    }

    pub(crate) fn bearer(&self) -> Option<&str> {
        let token = self.authorization.as_deref()?.strip_prefix("Bearer ")?;
        Some(js::trim(token)).filter(|token| !token.is_empty())
    }

    /// The cookie's token, else whatever the `Authorization` header bears.
    pub(crate) fn session_token(&self) -> Option<String> {
        self.cookie(SESSION_COOKIE)
            .or_else(|| self.bearer().map(str::to_owned))
    }

    /// The same, unless a connector asks, who has no Session.
    pub(crate) fn own_session_token(&self) -> Option<String> {
        let is_connector = self
            .bearer()
            .is_some_and(|token| token.starts_with(crate::CONNECTOR));
        self.session_token().filter(|_| !is_connector)
    }

    /// The token of a checkout as a guest.
    pub fn guest_token(&self) -> Option<String> {
        self.cookie(GUEST_COOKIE)
    }

    /// The cookie of this name. An empty one is no cookie, whatever came before it.
    fn cookie(&self, name: &str) -> Option<String> {
        self.kept(name).filter(|value| !value.is_empty())
    }

    /// The last cookie of this name that can be decoded. A name alone is an empty cookie. A cookie of
    /// any other name is not looked into.
    pub fn kept(&self, name: &str) -> Option<String> {
        self.cookie
            .as_deref()?
            .rsplit(';')
            .map(js::trim)
            .find_map(|part| match part.split_once('=') {
                Some((key, value)) if key == name => decoded(value),
                None if part == name => Some(String::new()),
                _ => None,
            })
    }
}

/// `decodeURIComponent`, or None where that throws.
fn decoded(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.as_bytes();
    while let [first, after @ ..] = rest {
        if *first == b'%' {
            let digits = after.get(..2)?;
            let digit = |at: usize| char::from(digits[at]).to_digit(16);
            bytes.push((digit(0)? * 16 + digit(1)?) as u8);
            rest = &after[2..];
        } else {
            bytes.push(*first);
            rest = after;
        }
    }
    String::from_utf8(bytes).ok()
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_connector_has_no_session_of_its_own() {
        let asked = |cookie: Option<&str>, authorization: Option<&str>| {
            let held = Credentials {
                cookie: cookie.map(str::to_owned),
                authorization: authorization.map(str::to_owned),
            };
            held.own_session_token()
        };
        let cookie = Some("chase_sets_session=one");
        assert_eq!(asked(cookie, None).as_deref(), Some("one"));
        assert_eq!(asked(cookie, Some("Bearer two")).as_deref(), Some("one"));
        assert_eq!(asked(None, Some("Bearer two")).as_deref(), Some("two"));
        assert_eq!(asked(cookie, Some("Bearer cc_three")), None);
        assert_eq!(asked(None, Some("Bearer cc_three")), None);
        assert_eq!(asked(None, None), None);
    }

    use super::*;

    fn cookies(header: &str) -> Credentials {
        Credentials {
            cookie: Some(header.into()),
            ..Credentials::default()
        }
    }

    #[test]
    fn a_cookie_wins_over_a_bearer_token_and_the_last_of_its_name_over_the_others() {
        let mut both = cookies("a=1; chase_sets_session=one;chase_sets_session=two%20b ; b");
        both.authorization = Some("Bearer  three ".into());
        assert_eq!(both.session_token().as_deref(), Some("two b"));
        both.cookie = Some("chase_sets_session=".into());
        assert_eq!(both.session_token().as_deref(), Some("three"));
        assert_eq!(both.guest_token(), None);
        both.cookie = Some("chase_sets_guest_checkout=g=1".into());
        assert_eq!(both.guest_token().as_deref(), Some("g=1"));
        for not_bearer in ["bearer x", "Bearer", "Bearer  ", "Basic x"] {
            both.authorization = Some(not_bearer.into());
            assert_eq!(both.session_token(), None, "{not_bearer}");
        }
    }

    #[test]
    fn a_cookie_that_cannot_be_decoded_names_nobody_and_spoils_no_other() {
        for broken in ["%", "%4", "%zz", "%C3", "%C3x", "%ED%A0%80", "%+1"] {
            let header = format!("chase_sets_session={broken}");
            assert_eq!(cookies(&header).session_token(), None, "{broken}");
            let header = format!("other={broken}; chase_sets_session=mine");
            assert_eq!(cookies(&header).session_token().as_deref(), Some("mine"));
        }
        let accented = cookies("chase_sets_session=%C3%A9\u{e9}");
        assert_eq!(accented.session_token().as_deref(), Some("\u{e9}\u{e9}"));
    }

    #[test]
    fn a_cookie_that_cannot_be_decoded_leaves_the_last_that_can_be() {
        for (header, token) in [
            ("chase_sets_session=good; chase_sets_session=%zz", "good"),
            ("chase_sets_session=%zz; chase_sets_session=good", "good"),
            (
                "chase_sets_session=a; chase_sets_session=b; chase_sets_session=%",
                "b",
            ),
        ] {
            assert_eq!(
                cookies(header).session_token().as_deref(),
                Some(token),
                "{header}"
            );
        }
    }

    #[test]
    fn a_name_alone_is_an_empty_cookie_and_hides_the_ones_before_it() {
        for (header, token) in [
            ("chase_sets_session", None),
            ("chase_sets_session=one; chase_sets_session", None),
            (
                "chase_sets_session=one; chase_sets_session ; chase_sets_session=%",
                None,
            ),
            ("chase_sets_session=one; chase_sets_session=", None),
            ("chase_sets_session; chase_sets_session=two", Some("two")),
            (
                "chase_sets_session=one; chase_sets_sessions;; other",
                Some("one"),
            ),
        ] {
            let mut caller = cookies(header);
            assert_eq!(caller.session_token().as_deref(), token, "{header}");
            caller.authorization = Some("Bearer three".into());
            assert_eq!(
                caller.session_token().as_deref(),
                token.or(Some("three")),
                "{header}"
            );
        }
    }

    #[test]
    fn repeated_credentials_are_one_text_as_in_node() {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("cookie", "a=1"),
            ("authorization", "Bearer one"),
            ("cookie", "b=\u{e9}"),
            ("authorization", "Bearer two"),
        ] {
            headers.append(name, HeaderValue::from_bytes(value.as_bytes()).unwrap());
        }
        let read = Credentials::of(&headers);
        assert_eq!(read.cookie.as_deref(), Some("a=1; b=\u{c3}\u{a9}"));
        assert_eq!(
            read.authorization.as_deref(),
            Some("Bearer one, Bearer two")
        );
        assert!(Credentials::of(&HeaderMap::new()).cookie.is_none());
    }
}
