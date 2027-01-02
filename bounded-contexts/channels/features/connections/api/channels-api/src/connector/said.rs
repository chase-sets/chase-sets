//! What an extension and a seller may send: `connectorRecord`, `connectorString` and `pkce` of Auth's
//! `connector-oauth.ts`, and the body and the query as `routes.ts` reads them.

use super::Refusal;
use chase_sets_api_mounts::Body;
use chase_sets_projection_runner::js;
use http::StatusCode;
use serde_json::{Map, Value};
use url::{Url, form_urlencoded};

/// How long a body may be.
pub const LARGEST: usize = 8192;
/// How long an id, a code or a token may be.
pub const LONGEST: usize = 512;

pub type Fields = Map<String, Value>;

/// The whole body, or that there is none that can be read.
pub async fn body(body: Body) -> Result<Value, Refusal> {
    let read = body.read_up_to(LARGEST).await;
    let bytes = read.map_err(|unread| match unread.status {
        StatusCode::PAYLOAD_TOO_LARGE => Refusal::InvalidRequest,
        _ => super::unavailable("a request could not be read to its end"),
    })?;
    let text = std::str::from_utf8(&bytes).map_err(|_| Refusal::InvalidRequest)?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    serde_json::from_str(text).map_err(|_| Refusal::InvalidRequest)
}

/// An object that has no member but these.
pub fn record(value: Value, keys: &[&str]) -> Result<Fields, Refusal> {
    match value {
        Value::Object(fields) if fields.keys().all(|key| keys.contains(&key.as_str())) => {
            Ok(fields)
        }
        _ => Err(Refusal::InvalidRequest),
    }
}

fn is_plain(text: &str, most: usize) -> bool {
    let is_odd = |c: char| js::is_whitespace(c) || matches!(c, '\0'..='\x1f' | '\x7f');
    !text.is_empty() && text.encode_utf16().count() <= most && !text.contains(is_odd)
}

/// A text without a blank, as every id and every secret is.
pub fn plain(text: &str) -> Result<&str, Refusal> {
    is_plain(text, LONGEST)
        .then_some(text)
        .ok_or(Refusal::InvalidRequest)
}

/// The same of a member.
pub fn string<'a>(fields: &'a Fields, name: &str) -> Result<&'a str, Refusal> {
    let text = fields.get(name).and_then(Value::as_str);
    plain(text.ok_or(Refusal::InvalidRequest)?)
}

/// A verifier, which its challenge was made of.
pub fn verifier(fields: &Fields) -> Result<&str, Refusal> {
    let text = string(fields, "code_verifier")?;
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"._~-".contains(&byte);
    let is_one = (43..=128).contains(&text.len()) && text.bytes().all(is_known);
    is_one.then_some(text).ok_or(Refusal::InvalidRequest)
}

/// A SHA-256 as base64url writes it.
pub fn is_challenge(text: &str) -> bool {
    let is_known = |byte: u8| byte.is_ascii_alphanumeric() || b"_-".contains(&byte);
    text.len() == 43 && text.bytes().all(is_known)
}

/// `redirect`: an address somebody can be sent back to. Whose it is, is another question.
pub fn redirect(fields: &Fields) -> Result<&str, Refusal> {
    let text = fields.get("redirect_uri").and_then(Value::as_str);
    let text = text.filter(|text| is_plain(text, 2048));
    let is_one = |text: &&str| {
        Url::parse(text).is_ok_and(|url| {
            let is_near = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
            url.username().is_empty()
                && url.password().unwrap_or_default().is_empty()
                && url.fragment().unwrap_or_default().is_empty()
                && (url.scheme() == "https" || url.scheme() == "http" && is_near)
        })
    };
    text.filter(is_one).ok_or(Refusal::InvalidRequest)
}

/// What the browser is sent to `authorize` with, each once and nothing else.
#[derive(Debug, Default, Eq, PartialEq)]
pub struct Asked {
    pub client: String,
    pub redirect: String,
    pub challenge: String,
    pub method: String,
    pub state: String,
}

pub fn asked(query: &str) -> Result<Asked, Refusal> {
    let mut asked = Asked::default();
    let mut kind = String::new();
    let mut seen = Vec::new();
    for (name, value) in form_urlencoded::parse(query.as_bytes()) {
        let place = match &*name {
            "response_type" => &mut kind,
            "client_id" => &mut asked.client,
            "redirect_uri" => &mut asked.redirect,
            "code_challenge" => &mut asked.challenge,
            "code_challenge_method" => &mut asked.method,
            "state" => &mut asked.state,
            _ => return Err(Refusal::InvalidRequest),
        };
        if seen.contains(&name) {
            return Err(Refusal::InvalidRequest);
        }
        *place = value.into_owned();
        seen.push(name);
    }
    let is_whole = seen.len() == 6 && kind == "code" && is_plain(&asked.state, LONGEST);
    is_whole.then_some(asked).ok_or(Refusal::InvalidRequest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_text_has_no_blank_and_an_end() {
        for text in ["a", "\u{e9}", &"a".repeat(512)] {
            assert_eq!(plain(text), Ok(text));
        }
        let long = "\u{1f600}".repeat(257);
        for text in [
            "", " ", "a b", "a\n", "a\0", "a\u{7f}", "\u{a0}", "\u{feff}", &long,
        ] {
            assert_eq!(plain(text), Err(Refusal::InvalidRequest), "{text:?}");
        }
    }

    #[test]
    fn a_record_has_only_the_members_it_may_have() {
        assert!(record(json!({}), &["token"]).is_ok());
        assert!(record(json!({ "token": null }), &["token"]).is_ok());
        for value in [
            json!({ "token": "a", "more": 1 }),
            json!([]),
            json!("a"),
            json!(null),
        ] {
            assert!(record(value, &["token"]).is_err());
        }
    }

    #[test]
    fn a_verifier_is_as_long_as_it_has_to_be() {
        let of = |text: String| record(json!({ "code_verifier": text }), &["code_verifier"]);
        for (text, is_one) in [
            ("a".repeat(43), true),
            ("~".repeat(128), true),
            ("a".repeat(42), false),
            ("a".repeat(129), false),
            (format!("{}+", "a".repeat(43)), false),
        ] {
            assert_eq!(
                verifier(&of(text.clone()).unwrap()).is_ok(),
                is_one,
                "{text}"
            );
        }
        assert!(is_challenge(&"-".repeat(43)));
        assert!(!is_challenge(&"~".repeat(43)));
        assert!(!is_challenge(&"a".repeat(44)));
    }

    #[test]
    fn somebody_is_sent_back_only_to_a_safe_address() {
        for (address, is_one) in [
            ("https://a.example/back", true),
            ("https://a.example/back#", true),
            ("http://localhost:8080/", true),
            ("http://127.0.0.1/", true),
            ("http://[::1]/", true),
            ("http://a.example/", false),
            ("https://a@b.example/", false),
            ("https://a.example/#b", false),
            ("ftp://localhost/", false),
            ("nowhere", false),
        ] {
            let fields = record(json!({ "redirect_uri": address }), &["redirect_uri"]).unwrap();
            assert_eq!(redirect(&fields).is_ok(), is_one, "{address}");
        }
    }

    #[test]
    fn a_question_says_each_thing_once() {
        let whole = "response_type=code&client_id=c&redirect_uri=https%3A%2F%2Fa.example%2F\
            &code_challenge=x&code_challenge_method=S256&state=s";
        let read = asked(whole).unwrap();
        assert_eq!(read.redirect, "https://a.example/");
        assert_eq!((&*read.client, &*read.state), ("c", "s"));
        // An empty part is no part.
        assert_eq!(asked(&format!("&{whole}&")), Ok(read));
        for query in [
            "",
            &format!("{whole}&state=s"),
            &format!("{whole}&more=1"),
            &format!("{whole}&=1"),
            &whole.replace("&state=s", ""),
            &whole.replace("state=s", "state="),
            &whole.replace("state=s", "state=a+b"),
            &whole.replace("=code&", "=token&"),
        ] {
            assert_eq!(asked(query), Err(Refusal::InvalidRequest), "{query}");
        }
    }
}
