use crate::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use chase_sets_projection_runner::Fact;
use ring::{
    aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey},
    digest,
    rand::{SystemRandom, generate},
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[cfg(feature = "native-postgres")]
mod card_origins;
#[cfg(feature = "native-postgres")]
mod disconnecting;
mod feeding;
mod sending;
mod signing_in;

const PROVIDER_TS: &str = include_str!("../../provider.ts");
const CONFIGURATION_TS: &str = include_str!("../../../domain/configuration.ts");
const CODECS_TS: &str = include_str!("../../../../credentials/domain/codecs.ts");
const CREDENTIALS_TS: &str = include_str!("../../../../credentials/api/runtime.ts");
const OAUTH_TS: &str = include_str!("../../../domain/oauth.ts");
const LOCATION_TS: &str = include_str!("../../setup-location.ts");
const FETCH_TS: &str = include_str!("../../ebay-fetch.ts");
const AT: &str = "2026-12-24T00:00:00.000Z";

/// Text without its line breaks and indentation.
fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn sha256(text: &str) -> String {
    let hash = digest::digest(&digest::SHA256, text.as_bytes());
    hash.as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn set_up(environment: Environment, values: [Option<&str>; 3], enabled: bool) -> String {
    let [id, secret, ru_name] = values;
    match Ebay::read(environment, id, secret, ru_name, enabled) {
        Ok(Some(ebay)) => ebay.environment().as_str().to_owned(),
        Ok(None) => "none".to_owned(),
        Err(Invalid) => "invalid".to_owned(),
    }
}

#[test]
fn an_application_is_read_as_the_incumbent_reads_it() {
    use Environment::{Production, Sandbox};
    let whole = [Some("id"), Some("secret"), Some("name")];
    assert_eq!(set_up(Sandbox, whole, false), "sandbox");
    assert_eq!(set_up(Production, whole, true), "production");
    let long = "a".repeat(2049);
    for wrong in [None, Some(""), Some(" \u{feff}"), Some("a\nb"), Some(&long)] {
        for at in 0..3 {
            let mut values = whole;
            values[at] = wrong;
            assert_eq!(set_up(Sandbox, values, true), "none");
            assert_eq!(set_up(Production, values, false), "none");
            assert_eq!(set_up(Production, values, true), "invalid");
        }
    }
    let marked = |mark| [Some("id"), Some(mark), Some("name")];
    assert_eq!(set_up(Sandbox, marked("PRD-1"), false), "none");
    assert_eq!(set_up(Sandbox, marked("SBX-1"), false), "sandbox");
    assert_eq!(set_up(Production, marked("SBX-1"), true), "invalid");
    assert_eq!(set_up(Production, marked("PRD-1"), true), "production");

    let incumbent = flat(CONFIGURATION_TS);
    for rule in [
        "if (environment === \"production\" && !productionEnabled) return null;",
        "value?.trim() && value.length <= 2048 && !/[\\r\\n\\u0000]/u.test(value)",
        "!clientSecret!.startsWith(environment === \"production\" ? \"SBX-\" : \"PRD-\")",
        "sandbox: { api: \"https://api.sandbox.ebay.com\",",
        "production: { api: \"https://api.ebay.com\",",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

#[test]
fn a_stand_in_is_on_this_machine() {
    let at = |base| {
        let ebay = Ebay::read(Environment::Sandbox, Some("i"), Some("s"), Some("r"), false);
        ebay.unwrap().unwrap().at(base).is_some()
    };
    assert!(at("http://127.0.0.1:8080"));
    for elsewhere in [
        "https://127.0.0.1:8080",
        "http://localhost:8080",
        "http://127.0.0.1",
        "http://127.0.0.1:8080/a",
        "http://a:b@127.0.0.1:8080",
        "http://127.0.0.1.example.test:8080",
        "https://api.sandbox.ebay.com",
    ] {
        assert!(!at(elsewhere), "{elsewhere}");
    }
}

/// Answers one request with each status and body in turn, and returns what was sent.
/// None hangs up instead.
async fn answer(listener: TcpListener, replies: &[Option<(u16, &str)>]) -> Vec<String> {
    let mut requests = Vec::new();
    for reply in replies {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !whole(&request) {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        requests.push(String::from_utf8(request).unwrap());
        if let Some((status, body)) = reply {
            let length = body.len();
            let reply = format!("HTTP/1.1 {status} A\r\nContent-Length: {length}\r\n\r\n{body}");
            // One who has read enough may have gone.
            let _ = stream.write_all(reply.as_bytes()).await;
        }
        let _ = stream.shutdown().await;
    }
    requests
}

/// Whether all that a request's head announces has come.
fn whole(request: &[u8]) -> bool {
    let request = String::from_utf8_lossy(request).to_ascii_lowercase();
    request.split_once("\r\n\r\n").is_some_and(|(head, body)| {
        let mut lines = head.lines();
        let length = lines.find_map(|line| line.strip_prefix("content-length: "));
        length.map_or(Ok(0), str::parse) == Ok(body.len())
    })
}

/// The application, and a stand-in for eBay that it asks.
async fn stand_in() -> (Ebay, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let (id, secret, ru_name) = (Some("i"), Some("s+"), Some("r"));
    let ebay = Ebay::read(Environment::Sandbox, id, secret, ru_name, false);
    (ebay.unwrap().unwrap().at(&base).unwrap(), listener)
}

/// What is asked of `path`, as the application `stand_in` returns asks it.
fn asked<'a>(request: &'a str, path: &str) -> &'a str {
    let (head, body) = request.split_once("\r\n\r\n").unwrap();
    let head = head.to_ascii_lowercase();
    assert!(head.starts_with(&format!("post {path} http/1.1\r\n")));
    // `i:s+` in base64.
    assert!(head.contains("\r\nauthorization: basic atpzkw==\r\n"));
    assert!(head.contains("\r\ncontent-type: application/x-www-form-urlencoded\r\n"));
    body
}

/// What eBay says to a call whose language it does not take.
const NO_LANGUAGE: &str = r#"{"errors":[{"errorId":25709}]}"#;

/// Answers one request as eBay's Inventory API does: only one that names a language is taken.
async fn takes(listener: TcpListener) -> bool {
    let (mut stream, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    while !whole(&request) {
        assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
    }
    let request = String::from_utf8(request).unwrap().to_ascii_lowercase();
    let languages = request
        .lines()
        .filter(|line| line.starts_with("accept-language:"));
    let named = languages.collect::<Vec<_>>() == ["accept-language: en-us"];
    let (status, body) = if named {
        (200, "{}")
    } else {
        (400, NO_LANGUAGE)
    };
    let length = body.len();
    let reply = format!("HTTP/1.1 {status} A\r\nContent-Length: {length}\r\n\r\n{body}");
    stream.write_all(reply.as_bytes()).await.unwrap();
    let _ = stream.shutdown().await;
    named
}

#[tokio::test]
async fn every_call_as_a_seller_names_its_language() {
    let upload = Feed::Upload {
        id: "1",
        name: "a.xml",
        document: "<a/>",
    };
    let body = || Some("{}".to_owned());
    for call in 0..14 {
        let (ebay, listener) = stand_in().await;
        let fed = async |step| ebay.feed(step, "t").await.map(|reply| reply.status());
        let sent = async |call| ebay.send(call, "/a", "t").await.map(|said| said.status);
        let ordered = async |body| {
            let reply = ebay.order("/a", "t", body).await;
            reply.map(|reply| reply.status())
        };
        let listed = async |what| {
            let answer = ebay.listings(what, "t", "{}".to_owned()).await;
            answer.map(|(status, _)| status)
        };
        let ask = async {
            match call {
                0 => ebay.get("/a", "t").await.map(|reply| reply.status()),
                1 => ordered(None).await,
                2 => ordered(body()).await,
                3 => listed(Listings::Search).await,
                4 => listed(Listings::Move).await,
                5 => fed(Feed::Create("{}")).await,
                6 => fed(upload).await,
                7 => fed(Feed::Status("1")).await,
                8 => fed(Feed::Answers("1")).await,
                9 => sent(Call::Get).await,
                10 => sent(Call::Put("{}".to_owned())).await,
                11 => ebay.keep_location("/a", "t", None).await,
                12 => ebay.keep_location("/a", "t", body()).await,
                _ => sent(Call::Post(body())).await,
            }
        };
        let answered = tokio::join!(ask, takes(listener));
        assert_eq!(answered, (Some(200), true), "{call}");
    }
    let rule = "headers: { \"accept-language\": \"en-US\", ...Object.fromEntries(new Headers(init?.headers)) },";
    assert!(flat(FETCH_TS).contains(rule));
}

/// A location is asked for once, with a length even where nothing is sent, and never where eBay points.
#[tokio::test]
async fn a_location_is_asked_for_as_the_incumbent_does() {
    for (body, status, expected) in [
        (None, "204 A", Some(204)),
        (Some("{\"a\":1}"), "400 A", Some(400)),
        (Some("{}"), "302 A\r\nLocation: /b", None),
    ] {
        let (ebay, listener) = stand_in().await;
        let ask = ebay.keep_location("/a/b", "t", body.map(str::to_owned));
        let answer = async {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !whole(&request) {
                assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
            }
            let reply = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n");
            stream.write_all(reply.as_bytes()).await.unwrap();
            String::from_utf8(request).unwrap()
        };
        let (said, request) = tokio::join!(ask, answer);
        assert_eq!(said, expected, "{status}");
        let (head, sent) = request.split_once("\r\n\r\n").unwrap();
        let head = head.to_ascii_lowercase();
        assert!(head.starts_with("post /a/b http/1.1\r\n"), "{head}");
        for line in [
            "authorization: bearer t",
            "content-type: application/json",
            "accept-language: en-us",
            "content-language: en-us",
            &format!("content-length: {}", body.unwrap_or_default().len()),
        ] {
            assert_eq!(head.lines().filter(|it| *it == line).count(), 1, "{line}");
        }
        assert_eq!(sent, body.unwrap_or_default());
    }
    let rule = "headers: { authorization: `Bearer ${accessToken}`, \"content-type\": \"application/json\", \"Accept-Language\": \"en-US\", \"Content-Language\": \"en-US\", }, body, }); await response.body?.cancel();";
    assert!(flat(LOCATION_TS).contains(rule));
}

/// eBay's limit counts for a move whatever comes with it. Any other answer has to be JSON.
#[tokio::test]
async fn a_limit_on_moves_needs_no_answer_that_can_be_read() {
    for (what, status, expected) in [
        (Listings::Move, 429, Some((429, Value::Null))),
        (Listings::Move, 400, None),
        (Listings::Search, 429, None),
    ] {
        let (ebay, listener) = stand_in().await;
        let replies = [Some((status, "slow down"))];
        let (said, _) = tokio::join!(
            ebay.listings(what, "t", "{}".to_owned()),
            answer(listener, &replies)
        );
        assert_eq!(said, expected, "{what:?} {status}");
    }
}

#[tokio::test]
async fn a_grant_is_revoked_with_the_incumbent_request_and_tries() {
    let said = |status| Some((status, "{}"));
    for replies in [
        &[said(200)][..],
        &[said(400)],
        &[said(302)],
        &[said(500), said(200)],
        &[said(429), said(503), said(500)],
        &[None],
    ] {
        let (ebay, listener) = stand_in().await;
        // Another request than those answered would find nobody there.
        let (last, requests) = tokio::join!(
            ebay.revoke("v^1.1#p^3 +/=&~*-._\u{e9}"),
            answer(listener, replies)
        );
        assert_eq!(requests.len(), replies.len());
        let said = replies.last().unwrap().map(|(status, _)| status);
        assert_eq!(last, said);
        for request in requests {
            // As URLSearchParams writes it.
            assert_eq!(
                asked(&request, "/identity/v1/oauth2/token/revoke"),
                "token=v%5E1.1%23p%5E3+%2B%2F%3D%26%7E*-._%C3%A9&token_type_hint=refresh_token"
            );
        }
    }
    let incumbent = flat(PROVIDER_TS);
    for rule in [
        "request(`${tokenUrl}/revoke`, { method: \"POST\",",
        "body: new URLSearchParams({ token: refreshToken, token_type_hint: \"refresh_token\" }),",
        "const signal = AbortSignal.timeout(10000); let status: number | null = null; for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) { try { status = await provider.revoke(refreshToken, signal); } catch { return null; } if (status !== 429 && status < 500) break; }",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
    assert_eq!(REVOCATION.as_millis(), 10_000);
}

/// What eBay says to a refresh that goes well.
const RENEWED: &str =
    r#"{"access_token":"synthetic-next","expires_in":7200,"token_type":"User Access Token"}"#;

#[tokio::test]
async fn tokens_are_refreshed_with_the_incumbent_request_and_once() {
    let before = TokenSet::decode(&stored(PRESENT)).unwrap();
    let padded = |length: usize| format!("{RENEWED}{}", " ".repeat(length - RENEWED.len()));
    let (longest, longer) = (padded(65536), padded(65537));
    for (reply, renewed) in [
        (Some((200, RENEWED)), true),
        (Some((201, RENEWED)), true),
        (Some((200, longest.as_str())), true),
        (Some((200, longer.as_str())), false),
        (Some((200, "{}")), false),
        (Some((200, "no")), false),
        (Some((302, RENEWED)), false),
        (Some((400, RENEWED)), false),
        (Some((429, RENEWED)), false),
        (Some((500, RENEWED)), false),
        (None, false),
    ] {
        let (ebay, listener) = stand_in().await;
        // A second request would find nobody there.
        let replies = [reply];
        let (tokens, requests) = tokio::join!(ebay.refresh(&before), answer(listener, &replies));
        let access = tokens.map(|tokens| tokens.access_token.to_string());
        assert_eq!(access.as_deref(), renewed.then_some("synthetic-next"));
        assert_eq!(
            asked(&requests[0], "/identity/v1/oauth2/token"),
            "grant_type=refresh_token&refresh_token=synthetic-refresh"
        );
    }

    let (ebay, listener) = stand_in().await;
    let without = TokenSet::decode(&stored(r#"{"kind":"absent"}"#)).unwrap();
    assert!(ebay.refresh(&without).await.is_none());
    let nobody = tokio::time::timeout(std::time::Duration::from_millis(50), listener.accept());
    assert!(nobody.await.is_err());

    let incumbent = flat(PROVIDER_TS);
    for rule in [
        "if (tokens.refresh.kind !== \"present\") throw new EbayConnectionError(\"provider-unavailable\"); const response = await request(tokenUrl, { method: \"POST\", signal, headers: { authorization: basic, \"content-type\": \"application/x-www-form-urlencoded\" }, body: new URLSearchParams({ grant_type: \"refresh_token\", refresh_token: tokens.refresh.token }), });",
        "return parseRefreshResponse(await readEbayProviderJson(response), new Date().toISOString(), tokens);",
        "maximumBytes = 65536,",
        "if ((!response.ok && !acceptErrorBody) || !response.body)",
        "{ ...init, redirect: \"error\", cache: \"no-store\" }",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
    let refresh = flat(include_str!("../../credential-refresh.ts"));
    assert!(refresh.contains("deps.provider.refresh(retained, AbortSignal.timeout(20000))"));
    assert_eq!(REFRESHING.as_millis(), 20_000);
}

#[test]
fn an_answer_is_taken_only_as_the_incumbent_takes_it() {
    let before = TokenSet::decode(&stored(PRESENT)).unwrap();
    let now = credential::instant(AT).unwrap();
    let renewed = |answer: &str| before.renewed(answer.as_bytes(), now);
    let written = |refresh: &str| {
        let bytes = String::from_utf8(stored(refresh)).unwrap();
        bytes
            .replace("synthetic-access", "synthetic-next")
            .into_bytes()
    };
    // The refresh token is good for the next refresh as well, unless eBay replaces it.
    let kept = renewed(RENEWED).unwrap();
    assert_eq!(kept.encode().unwrap().as_slice(), written(PRESENT));
    let more = |fields: &str| RENEWED.replace('}', &format!(",{fields}}}"));
    let replaced = renewed(&more(
        r#""refresh_token":"synthetic-other","refresh_token_expires_in":1"#,
    ));
    let other =
        r#"{"kind":"present","token":"synthetic-other","expiresAt":"2026-12-24T00:00:01.000Z"}"#;
    assert_eq!(
        replaced.as_ref().unwrap().encode().unwrap().as_slice(),
        written(other)
    );
    assert_eq!(kept.access(), Some((now, now + 7_200_000)));

    // Only another token begins another generation.
    let later = before.renewed(RENEWED.replace("next", "access").as_bytes(), now + 1);
    assert!(!later.unwrap().differs(&before));
    for other in [&kept, replaced.as_ref().unwrap()] {
        assert!(other.differs(&before) && before.differs(other));
    }
    let without = TokenSet::decode(&stored(r#"{"kind":"absent"}"#)).unwrap();
    assert!(before.differs(&without) && without.differs(&before));

    let lasts = |seconds: &str| RENEWED.replace("7200", seconds);
    for good in ["1", "7200.0", "7.2e3", "315360000"] {
        assert!(renewed(&lasts(good)).is_some(), "{good}");
    }
    let access = |token: &str| RENEWED.replace("synthetic-next", token);
    assert!(renewed(&access(&"a".repeat(16384))).is_some());
    // Of a member that is given again the last counts, whatever came before it.
    for first in [
        r#""expires_in":"a""#,
        r#""token_type":null"#,
        r#""access_token":[1]"#,
    ] {
        let answer = RENEWED.replace('{', &format!("{{{first},"));
        let renewed = renewed(&answer).expect(first);
        assert_eq!(renewed.encode().unwrap().as_slice(), written(PRESENT));
    }
    for wrong in [
        lasts("0"),
        lasts("-1"),
        lasts("1.5"),
        lasts("315360001"),
        lasts("1e400"),
        lasts("null"),
        lasts("\"7200\""),
        access(""),
        access("a\\u0000"),
        access("a\\u001f"),
        access("a\\ud800"),
        access(&"a".repeat(16385)),
        RENEWED.replace("User", "Application"),
        RENEWED.replace("access_token", "token"),
        more(r#""more":1"#),
        more(r#""expires_in":"7200""#),
        more(r#""refresh_token":"a""#),
        more(r#""refresh_token_expires_in":1"#),
        more(r#""refresh_token":null,"refresh_token_expires_in":1"#),
        more(r#""refresh_token":"","refresh_token_expires_in":1"#),
        more(r#""refresh_token":"a\u001f","refresh_token_expires_in":1"#),
        more(r#""refresh_token":"a","refresh_token_expires_in":0"#),
        r#"["synthetic-next",7200,"User Access Token"]"#.to_owned(),
        "null".to_owned(),
        String::new(),
    ] {
        assert!(renewed(&wrong).is_none(), "{wrong}");
    }

    let incumbent = flat(OAUTH_TS);
    for rule in [
        "const replacement = !!value && typeof value === \"object\" && Object.hasOwn(value, \"refresh_token\"); closed(value, [ \"access_token\", \"expires_in\", \"token_type\", ...(replacement ? [\"refresh_token\", \"refresh_token_expires_in\"] : []), ]); text(value.access_token, 16384);",
        "if (replacement) text(value.refresh_token, 16384);",
        ": retained.refresh, accessExpiresAt: tokenExpiry(value.expires_in, issuedAt), issuedAt,",
        "seconds < 1 || seconds > 315360000 ||",
        "/[\\u0000-\\u001f\\uD800-\\uDFFF]/u.test(value)",
    ] {
        assert!(incumbent.contains(rule), "{rule}");
    }
}

fn key() -> [u8; 32] {
    generate(&SystemRandom::new()).unwrap().expose()
}

fn keyring(active: &str, keys: &[(&str, &[u8])]) -> String {
    let keys: Vec<Value> = keys
        .iter()
        .map(|(id, key)| json!({ "keyId": id, "keyBase64": STANDARD.encode(key) }))
        .collect();
    json!({ "activeKeyId": active, "keys": keys }).to_string()
}

#[test]
fn a_keyring_is_taken_only_as_the_incumbent_takes_it() {
    let (one, two) = (key(), key());
    let read = |json: &str| match Keyring::read(Some(json)) {
        Ok(Some(_)) => "read",
        Ok(None) => "none",
        Err(Invalid) => "invalid",
    };
    assert_eq!(read(&keyring("key-1", &[("key-1", &one)])), "read");
    assert_eq!(
        read(&keyring("key_2", &[("key-1", &one), ("key_2", &two)])),
        "read"
    );
    assert_eq!(read(""), "none");
    assert!(matches!(Keyring::read(None), Ok(None)));

    let encoded = STANDARD.encode(one);
    let entry = format!(r#"{{"keyId":"a","keyBase64":"{encoded}"}}"#);
    let many: Vec<String> = (0..33).map(|n| format!("k{n}")).collect();
    let many: Vec<(&str, &[u8])> = many.iter().map(|id| (id.as_str(), &one[..])).collect();
    for wrong in [
        "{}".to_owned(),
        "[]".to_owned(),
        "null".to_owned(),
        keyring("other", &[("key-1", &one)]),
        keyring("a", &[]),
        keyring("k0", &many),
        keyring("a", &[("a", &one), ("a", &two)]),
        keyring("a", &[("a", &one[..31])]),
        keyring("a b", &[("a b", &one)]),
        keyring(&"a".repeat(65), &[(&"a".repeat(65), &one)]),
        format!(r#"{{"activeKeyId":"a","keys":[{entry}],"more":1}}"#),
        format!(r#"{{"activeKeyId":"a","activeKeyId":"a","keys":[{entry}]}}"#),
        format!(r#"{{"activeKeyId":"a","keys":[["a","{encoded}"]]}}"#),
        format!(r#"["a",[{entry}]]"#),
        // Another spelling of the same bytes.
        format!(r#"{{"activeKeyId":"a","keys":[{entry}]}}"#).replace("=\"", "\""),
        format!("{}{}", keyring("a", &[("a", &one)]), " ".repeat(16384)),
    ] {
        assert_eq!(read(&wrong), "invalid");
    }
}

fn tokens(refresh: Value) -> Value {
    json!({
        "format": "ChannelOAuthTokenSet/v1",
        "accessToken": "synthetic-access",
        "refresh": refresh,
        "accessExpiresAt": "2026-12-24T02:00:00.000Z",
        "issuedAt": AT,
    })
}

/// The bytes the incumbent stores for `tokens`, whose order is not serde_json's.
fn stored(refresh: &str) -> Vec<u8> {
    format!(
        r#"{{"format":"ChannelOAuthTokenSet/v1","accessToken":"synthetic-access","refresh":{refresh},"accessExpiresAt":"2026-12-24T02:00:00.000Z","issuedAt":"{AT}"}}"#
    )
    .into_bytes()
}

const PRESENT: &str =
    r#"{"kind":"present","token":"synthetic-refresh","expiresAt":"2026-12-25T00:00:00.000Z"}"#;

#[test]
fn a_token_set_is_read_only_from_the_bytes_the_incumbent_writes() {
    let whole = TokenSet::decode(&stored(PRESENT)).unwrap();
    assert_eq!(whole.encode().unwrap().as_slice(), stored(PRESENT));
    let end = credential::instant("2026-12-25T00:00:00.000Z").unwrap();
    assert_eq!(whole.refresh_token(end - 1), Some("synthetic-refresh"));
    assert_eq!(whole.refresh_token(end), None);

    let endless = r#"{"kind":"present","token":"synthetic-refresh","expiresAt":null}"#;
    let endless = TokenSet::decode(&stored(endless)).unwrap();
    assert_eq!(endless.refresh_token(i64::MAX), Some("synthetic-refresh"));
    let absent = TokenSet::decode(&stored(r#"{"kind":"absent"}"#)).unwrap();
    assert_eq!(absent.refresh_token(0), None);

    // The same set in another order, or with a space, is not what was sealed.
    let order = tokens(serde_json::from_str(PRESENT).unwrap()).to_string();
    let spaced = String::from_utf8(stored(PRESENT))
        .unwrap()
        .replace(":\"synthetic", ": \"synthetic");
    for wrong in [
        order.into_bytes(),
        spaced.into_bytes(),
        b"{}".to_vec(),
        vec![0xff],
    ] {
        assert!(TokenSet::decode(&wrong).is_none());
    }
    for wrong in [
        r#"{"kind":"other"}"#,
        r#"{"kind":"present","token":"","expiresAt":null}"#,
        r#"{"kind":"present","token":"a"}"#,
        r#"{"kind":"present","token":"a","expiresAt":"2026-13-01T00:00:00Z"}"#,
        r#"{"kind":"absent","token":"a"}"#,
    ] {
        assert!(TokenSet::decode(&stored(wrong)).is_none(), "{wrong}");
    }
    let long = format!(
        r#"{{"kind":"present","token":"{}","expiresAt":null}}"#,
        "a".repeat(16385)
    );
    assert!(TokenSet::decode(&stored(&long)).is_none());
}

fn envelope() -> Envelope {
    Envelope {
        row_id: "credential-1".into(),
        provider: PROVIDER.into(),
        environment: "sandbox".into(),
        account: "acc_1".into(),
        connection: "chn_1".into(),
        generation: 2,
        revision: 3,
        key_id: "key-1".into(),
        created_at: AT.into(),
        updated_at: "2026-12-24T01:00:00.000Z".into(),
    }
}

#[test]
fn a_credential_opens_only_as_it_was_sealed() {
    let (key, other) = (key(), key());
    let aad = format!(
        r#"["ChannelCredentialEnvelope/v1","credential-1","oauth-token-set","ebay","sandbox","acc_1","chn_1","ChannelOAuthTokenSet/v1",2,3,"key-1","{AT}","2026-12-24T01:00:00.000Z"]"#
    );
    let nonce: [u8; 12] = generate(&SystemRandom::new()).unwrap().expose();
    let mut ciphertext = stored(PRESENT);
    let tag = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &key).unwrap())
        .seal_in_place_separate_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(aad),
            &mut ciphertext,
        )
        .unwrap();
    let sealed = |iv: usize, tag: &[u8]| Sealed {
        iv: nonce[..iv].to_vec(),
        ciphertext: ciphertext.clone(),
        tag: tag.to_vec(),
    };
    let ring = |keys: &[(&str, &[u8])]| Keyring::read(Some(&keyring(keys[0].0, keys)));
    let ring = |keys: &[(&str, &[u8])]| ring(keys).unwrap().unwrap();
    // The active key seals; any other still opens what it sealed.
    let opened =
        ring(&[("key-2", &other), ("key-1", &key)]).open(&envelope(), &sealed(12, tag.as_ref()));
    assert_eq!(
        opened.unwrap().encode().unwrap().as_slice(),
        stored(PRESENT)
    );

    let ours = ring(&[("key-1", &key)]);
    let why = |keyring: &Keyring, envelope: &Envelope, sealed: &Sealed| {
        keyring.open(envelope, sealed).err().unwrap()
    };
    let mut changed = tag.as_ref().to_vec();
    changed[0] ^= 1;
    for wrong in [
        sealed(11, tag.as_ref()),
        sealed(12, &tag.as_ref()[..15]),
        sealed(12, &changed),
    ] {
        assert_eq!(why(&ours, &envelope(), &wrong), Closed::Unavailable);
    }
    for keys in [("key-1", &other), ("key-2", &key)] {
        let keyring = ring(&[(keys.0, keys.1)]);
        let whole = sealed(12, tag.as_ref());
        assert_eq!(why(&keyring, &envelope(), &whole), Closed::Unavailable);
    }
    let changes: [fn(&mut Envelope); 9] = [
        |e| e.row_id.push('2'),
        |e| e.provider.push('2'),
        |e| e.environment = "production".into(),
        |e| e.account.push('2'),
        |e| e.connection.push('2'),
        |e| e.generation += 1,
        |e| e.revision += 1,
        |e| e.created_at = "2026-12-24T00:00:01.000Z".into(),
        |e| e.updated_at = AT.into(),
    ];
    for change in changes {
        let mut moved = envelope();
        change(&mut moved);
        let whole = sealed(12, tag.as_ref());
        assert_eq!(why(&ours, &moved, &whole), Closed::Unavailable);
    }
    assert!(flat(CODECS_TS).contains(
        "JSON.stringify([ value.version, value.rowId, value.kind, value.providerKey, value.environment, value.accountId, value.connectionId, value.payloadFormat, value.tokenGeneration, value.envelopeRevision, value.keyId, value.createdAt, value.updatedAt, ])"
    ));
}

#[test]
fn a_credential_is_damaged_only_where_no_key_cures_it() {
    let (ours, other) = (key(), key());
    let ring = |key: &[u8]| Keyring::read(Some(&keyring("key-1", &[("key-1", key)])));
    let ring = |key: &[u8]| ring(key).unwrap().unwrap();
    let sealed = |contents: &[u8]| {
        let nonce: [u8; 12] = generate(&SystemRandom::new()).unwrap().expose();
        let mut ciphertext = contents.to_vec();
        let tag = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, &ours).unwrap())
            .seal_in_place_separate_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(envelope().aad()),
                &mut ciphertext,
            )
            .unwrap();
        Sealed {
            iv: nonce.to_vec(),
            ciphertext,
            tag: tag.as_ref().to_vec(),
        }
    };
    let why = |key: &[u8], sealed: &Sealed| ring(key).open(&envelope(), sealed).err();
    // What opens and holds no tokens. With another key nothing is known of it.
    let foreign = sealed(b"synthetic-no-tokens");
    assert_eq!(why(&ours, &foreign), Some(Closed::Damaged));
    assert_eq!(why(&other, &foreign), Some(Closed::Unavailable));
    // An impossible length, whichever key is here.
    for length in [0, 32769] {
        let impossible = sealed(&vec![b'a'; length]);
        assert_eq!(why(&ours, &impossible), Some(Closed::Damaged));
        assert_eq!(why(&other, &impossible), Some(Closed::Damaged));
    }
    let longest = sealed(&vec![b'a'; 32768]);
    assert_eq!(why(&other, &longest), Some(Closed::Unavailable));
    assert!(flat(CREDENTIALS_TS).contains(
        "if (row.ciphertext.length < 1 || row.ciphertext.length > 32768) throw new ChannelCredentialError(\"damaged\"); let bytes: Buffer; try { const key = keys.get(row.keyId); if (!key) throw new Error(); bytes = openSecretEnvelope(key, encodeEnvelopeAad(metadata(row)), row); } catch { throw new ChannelCredentialError(\"unavailable\"); } try { decodeTokenSet(bytes); return bytes; } catch { bytes.fill(0); throw new ChannelCredentialError(\"damaged\"); }"
    ));
}

/// A token set that only one runtime reads would have healthy sellers asked to renew
/// their access.
#[test]
fn a_token_set_is_what_the_incumbent_takes_it_for() {
    let codecs = flat(CODECS_TS);
    let from = codecs.find("function closed(").unwrap();
    let to = codecs.find("export function encodeEnvelopeAad(").unwrap();
    assert_eq!(
        sha256(&codecs[from..to]),
        "e281ae8fbcff4bf5d232a7722da56083b6b639aa4aa79ea5154bad91e6b18fdd"
    );
}

#[test]
fn a_credential_is_sealed_again_for_its_row_with_the_active_key() {
    let (one, two) = (key(), key());
    let keys = keyring("key-2", &[("key-1", &one), ("key-2", &two)]);
    let ring = Keyring::read(Some(&keys)).unwrap().unwrap();
    let before = TokenSet::decode(&stored(PRESENT)).unwrap();
    let now = credential::instant(AT).unwrap();
    let renewed = before.renewed(RENEWED.as_bytes(), now).unwrap();
    let at = "2026-12-24T01:30:00.000Z";
    // The next generation begins only with another token.
    for (tokens, generation) in [(&before, 2), (&renewed, 3)] {
        let (after, sealed) = ring.reseal(&envelope(), &before, tokens, at).unwrap();
        // What a seller gives anew begins it whatever they give.
        let given = ring.supersede(&envelope(), tokens, at, true).unwrap().0;
        assert_eq!((given.generation, given.revision), (3, 4));
        let expected = Envelope {
            generation,
            revision: 4,
            key_id: "key-2".into(),
            updated_at: at.into(),
            ..envelope()
        };
        assert!(after == expected);
        assert_eq!((sealed.iv.len(), sealed.tag.len()), (12, 16));
        let opened = ring.open(&after, &sealed).ok().unwrap();
        assert_eq!(opened.encode(), tokens.encode());
        assert!(ring.open(&envelope(), &sealed).is_err());
        // Never twice with one nonce.
        let again = ring.reseal(&envelope(), &before, tokens, at).unwrap();
        assert_ne!(again.1.iv, sealed.iv);
    }
}

#[test]
fn an_instant_is_one_the_incumbent_takes() {
    assert_eq!(credential::instant("1970-01-01T00:00:01.5Z"), Some(1500));
    assert_eq!(credential::instant("1970-01-01t01:00:00+01:00"), Some(0));
    for wrong in [
        "1970-01-01",
        "1970-01-01 00:00:00Z",
        "1970-02-30T00:00:00Z",
        "1970-01-01T24:00:00Z",
        "1970-01-01T00:00:60Z",
        "1970-01-01T00:00:00",
        "1970-01-01T00:00:00+24:00",
    ] {
        assert_eq!(credential::instant(wrong), None, "{wrong}");
    }
}

fn history(events: &[(&str, Value)]) -> Vec<Fact> {
    (1..)
        .zip(events)
        .map(|(version, (kind, payload))| Fact {
            id: format!("evt_{version}"),
            stream: "channels.connection-chn_1".into(),
            version,
            position: version,
            kind: format!("channels.connection.{kind}"),
            payload: payload.clone(),
            recorded_at: AT.into(),
            occurred_at: AT.into(),
            trace_id: None,
        })
        .collect()
}

#[test]
fn a_connection_is_what_its_history_says() {
    let connected = |id| {
        let of = json!({ "connectionId": id, "accountId": "acc_1", "providerKey": "ebay", "environment": "sandbox", "createdAt": AT });
        ("connected", of)
    };
    let activated = json!({ "connectionId": "chn_1", "credentialReference": "credential-1", "bindings": [{ "storageLocationId": "loc_1", "revision": 0 }] });
    let only = || json!({ "connectionId": "chn_1" });
    let whole = [
        connected("chn_1"),
        ("activated", activated),
        ("paused", only()),
        ("resumed", only()),
        ("disconnected", only()),
    ];
    let statuses = [
        Status::PendingSetup,
        Status::Active,
        Status::Paused,
        Status::Active,
        Status::Disconnected,
    ];
    for (length, status) in (1..).zip(statuses) {
        let read = read_connection(&history(&whole[..length]), "chn_1").unwrap();
        let version = i64::try_from(length).unwrap();
        assert_eq!((read.status, read.version), (status, version));
        assert_eq!(
            (
                read.account.as_str(),
                read.provider.as_str(),
                read.environment.as_str()
            ),
            ("acc_1", "ebay", "sandbox")
        );
    }
    assert_eq!(read_connection(&history(&whole), "chn_2"), None);
    for wrong in [
        vec![],
        vec![("paused", only())],
        vec![connected("chn_2")],
        vec![connected("chn_1"), connected("chn_1")],
        vec![
            connected("chn_1"),
            ("paused", json!({ "connectionId": "chn_2" })),
        ],
        vec![connected("chn_1"), ("paused", json!({}))],
        vec![connected("chn_1"), ("other", only())],
        vec![
            connected("chn_1"),
            ("disconnected", only()),
            ("resumed", only()),
        ],
    ] {
        assert_eq!(read_connection(&history(&wrong), "chn_1"), None);
    }
}

#[cfg(feature = "native-postgres")]
mod closing {
    use super::*;
    use crate::{closure::*, postgres::*};

    const EPOCHS_TS: &str = include_str!("../../../../connections/api/owner-epochs.ts");
    const JOURNAL_TS: &str = include_str!(
        "../../../../../../../infrastructure/event-core-postgres/configuration-epoch.ts"
    );
    const BINDING_TS: &str = include_str!("../../../read-model/binding.ts");
    const CONNECTION_TS: &str = include_str!("../../runtime.ts");

    #[test]
    fn it_runs_the_incumbent_statements() {
        let (epochs, journal) = (flat(EPOCHS_TS), flat(JOURNAL_TS));
        for (sql, incumbent) in [
            (IDENTIFY.replace("gen_random_uuid()::text", "$1"), &epochs),
            (IDENTITY.into(), &epochs),
            (IDENTITY.into(), &journal),
            (LOCK.into(), &epochs),
            (LOCK.into(), &journal),
            (STREAM.into(), &epochs),
            (CREATION.into(), &epochs),
            (HEAD.into(), &journal),
            (RECORDS.replace("record::text", "record"), &journal),
            (RECORD.replace("::text::json", "::json"), &journal),
            (MOVE_HEAD.into(), &journal),
        ] {
            assert!(incumbent.contains(&format!("\"{sql}\"")), "{sql}");
        }
        let binding = flat(BINDING);
        let (_, from) = binding.split_once(" FROM ").unwrap();
        assert!(flat(BINDING_TS).contains(&format!("SELECT * FROM {from}`")));
        let credentials = flat(CREDENTIALS_TS);
        for rule in [
            &format!("{} AND version = $11", flat(REWRITE)),
            &format!("`{}`", flat(CREATE)),
            "await current(db, expected); const bytes = encodeTokenSet(payload); try { return await rewrite( db, expected, { ...expected, tokenGeneration: nextCredentialCounter(expected.tokenGeneration), envelopeRevision: nextCredentialCounter(expected.envelopeRevision), keyId: active().keyId, updatedAt: at, }, bytes, );",
            "rowId: `credential-${randomUUID()}`, kind: \"oauth-token-set\", providerKey: binding.providerKey, environment: binding.environment, accountId: binding.accountId, connectionId: binding.connectionId, payloadFormat: \"ChannelOAuthTokenSet/v1\", tokenGeneration: 1, envelopeRevision: 1, keyId, createdAt: at, updatedAt: at,",
            "const materialChanged = beforeTokens.accessToken !== afterTokens.accessToken || beforeTokens.refresh.kind !== afterTokens.refresh.kind || (beforeTokens.refresh.kind === \"present\" && afterTokens.refresh.kind === \"present\" && beforeTokens.refresh.token !== afterTokens.refresh.token);",
            "tokenGeneration: materialChanged ? nextCredentialCounter(expected.tokenGeneration) : expected.tokenGeneration, envelopeRevision: nextCredentialCounter(expected.envelopeRevision), keyId: active().keyId, updatedAt: at,",
        ] {
            assert!(credentials.contains(rule), "{rule}");
        }
    }

    #[test]
    fn a_grant_is_given_where_the_incumbent_gives_it() {
        let connection = flat(CONNECTION_TS);
        for rule in [
            "configured(); const execute = async (db: PgQueryable) => { const { binding, envelope } = await current(db, target);",
            &format!(
                "if (!issuedHere(envelope) || !binding.capabilities.includes(\"{SELLER_SETUP}\")) throw new EbaySetupError(\"credential-not-current\"); const material = await tokens(db, envelope);"
            ),
            "if (!material.accessExpiresAt || Date.parse(material.accessExpiresAt) <= now().getTime()) throw new EbaySetupError(\"credential-not-current\"); return work(db, envelope, material, binding.capabilities);",
            "!config || envelope.environment === config.environment;",
        ] {
            assert!(connection.contains(rule), "{rule}");
        }
    }

    fn marketplace() -> Consumer {
        Consumer {
            store_id: MARKETPLACE.into(),
            incarnation: "synthetic-marketplace".into(),
        }
    }

    fn registered() -> Record {
        Record::Registered {
            consumer: marketplace(),
        }
    }

    /// A journal after a change that Marketplace answered for and the start of
    /// another, with each text and digest as the incumbent's own functions make them.
    const WRITTEN: [(&str, &str); 6] = [
        (
            r#"{"kind":"REGISTERED","consumer":{"storeId":"marketplace","incarnation":"synthetic-marketplace"}}"#,
            "8e2e665f7f391b0ffa5936f13daf9965285cb119ab6f2a9a8c2bef09ecf4dc81",
        ),
        (
            r#"{"kind":"CLOSING","epoch":0,"topologyRevision":1}"#,
            "1e02a66628fc24204a8c092d9e6d1765796cb544883401c47b78c635a406a2fb",
        ),
        (
            r#"{"kind":"RECEIPT","epoch":0,"topologyRevision":1,"consumer":{"storeId":"marketplace","incarnation":"synthetic-marketplace"}}"#,
            "63fa305b89a62f2a0926afb74f7adce46c6e15c636677e2a1a1dbb5057e03d06",
        ),
        (
            r#"{"kind":"APPLIED","epoch":0,"topologyRevision":1}"#,
            "3e2f9f2cdc2058d1aff0ce711f6f8812c8265f40897d15f1a2de09b40efdaca5",
        ),
        (
            r#"{"kind":"CLOSING","epoch":1,"topologyRevision":1}"#,
            "cafa7e9c1a5e8928c15b3cb24e0f1d92daf56f2a44e8cdc5c24ed43bcfd94ba4",
        ),
        (
            r#"{"kind":"BLOCKED","reason":"consumer marketplace closure unavailable"}"#,
            "bcd40dcd635007aa23b7d72749218bf3d1285c6814edc9f0826bb5bf343d9ab2",
        ),
    ];

    fn written() -> (Option<(String, String)>, Vec<Stored>) {
        let rows: Vec<Stored> = (1..)
            .zip(WRITTEN)
            .map(|(n, (text, digest))| (n.to_string(), text.into(), digest.into()))
            .collect();
        (Some(("6".into(), WRITTEN[5].1.into())), rows)
    }

    #[test]
    fn a_journal_is_written_and_checked_as_the_incumbent_does() {
        let mut epoch = Epoch::created("synthetic-channels", 0).unwrap();
        let mut last = "0".repeat(64);
        let mut add = |epoch: &mut Epoch, record: Record, at: usize| {
            let text = serde_json::to_string(&record).unwrap();
            last = chained(&last, &text);
            assert_eq!((text.as_str(), last.as_str()), WRITTEN[at]);
            epoch.apply(&record).unwrap();
        };
        add(&mut epoch, registered(), 0);
        let begins = epoch.begin();
        add(&mut epoch, begins, 1);
        assert!(epoch.waits());
        assert_eq!(epoch.apply(&epoch.clone().finish()), None);
        let guard = Record::ClosedThrough {
            guard: epoch.guard(),
        };
        assert_eq!(
            serde_json::to_string(&guard).unwrap(),
            r#"{"kind":"CLOSED_THROUGH","guard":{"sourceIncarnation":"synthetic-channels","keyCreationEpoch":0,"closedThroughEpoch":0,"topologyRevision":1}}"#
        );
        let receipt = epoch.receipt(&marketplace());
        add(&mut epoch, receipt, 2);
        assert!(!epoch.waits());
        let applied = epoch.finish();
        add(&mut epoch, applied, 3);
        // The next closing asks again.
        assert!(epoch.waits() && !epoch.closing);
        let begins = epoch.begin();
        add(&mut epoch, begins, 4);
        let reason = "consumer marketplace closure unavailable".into();
        add(&mut epoch, Record::Blocked { reason }, 5);
        assert!(epoch.blocked && epoch.closing);

        let (head, rows) = written();
        let (records, digest) = decode(head, &rows).unwrap();
        assert_eq!((records.len(), digest.as_str()), (6, WRITTEN[5].1));
        assert_eq!(decode(None, &[]), Some((vec![], "0".repeat(64))));
    }

    #[test]
    fn a_journal_that_was_cut_changed_or_reordered_is_refused() {
        let refused = |change: fn(&mut Option<(String, String)>, &mut Vec<Stored>)| {
            let (mut head, mut rows) = written();
            change(&mut head, &mut rows);
            decode(head, &rows).is_none()
        };
        assert!(refused(|head, _| *head = None));
        assert!(refused(|_, rows| rows.clear()));
        assert!(refused(|_, rows| drop(rows.pop())));
        assert!(refused(|_, rows| drop(rows.remove(0))));
        assert!(refused(|_, rows| rows.swap(0, 1)));
        assert!(refused(|_, rows| rows[5].0 = "7".into()));
        assert!(refused(|_, rows| rows[3].1 = rows[3].1.replace(',', ", ")));
        assert!(refused(|_, rows| rows[3].2 = "0".repeat(64)));
        assert!(refused(|head, _| head.as_mut().unwrap().0 = "5".into()));
        assert!(refused(|head, _| head.as_mut().unwrap().1 = "0".repeat(64)));
    }

    #[test]
    fn a_record_that_cannot_come_next_is_refused() {
        let open = {
            let mut epoch = Epoch::created("synthetic-channels", 0).unwrap();
            epoch.apply(&registered()).unwrap();
            epoch
        };
        let mut closing = open.clone();
        closing.apply(&open.begin()).unwrap();
        let mut answered = closing.clone();
        answered.apply(&closing.receipt(&marketplace())).unwrap();
        let stranger = Consumer {
            store_id: MARKETPLACE.into(),
            incarnation: "synthetic-copy".into(),
        };
        let created = Record::Created {
            source_incarnation: "synthetic-channels".into(),
            key_creation_epoch: 0,
        };
        let blocked = || Record::Blocked { reason: "a".into() };
        let later = |record: Record| match record {
            Record::Closing {
                epoch,
                topology_revision,
            } => Record::Closing {
                epoch: epoch + 1,
                topology_revision,
            },
            record => record,
        };
        let retired = |consumer| Record::Retired { consumer };
        for (epoch, record) in [
            (&open, created),
            (&open, registered()),
            (&open, retired(stranger.clone())),
            (&open, later(open.begin())),
            (&open, open.receipt(&marketplace())),
            (&open, open.finish()),
            (&open, blocked()),
            (&closing, open.begin()),
            (&closing, retired(marketplace())),
            (&closing, closing.receipt(&stranger)),
            (&closing, closing.finish()),
            (
                &closing,
                Record::Blocked {
                    reason: "a".repeat(513),
                },
            ),
            (&answered, closing.receipt(&marketplace())),
        ] {
            assert_eq!(epoch.clone().apply(&record), None, "{record:?}");
        }
        let mut alone = open.clone();
        alone.apply(&retired(marketplace())).unwrap();
        assert!(!alone.waits());
        assert_eq!(alone.guard().topology_revision, 2);
        for wrong in ["", "\0", &"a".repeat(513)] {
            assert_eq!(Epoch::created(wrong, 0), None);
        }
        assert_eq!(Epoch::created("a", (1 << 53) - 1), None);
    }

    #[test]
    fn a_store_only_ever_closes_further() {
        let guard = |epoch, topology| Guard {
            source_incarnation: "synthetic-channels".into(),
            key_creation_epoch: 1,
            closed_through_epoch: epoch,
            topology_revision: topology,
        };
        let last = guard(4, 2);
        assert!(guard(1, 0).follows(None) && guard(5, 2).follows(Some(&last)));
        for wrong in [guard(4, 2), guard(3, 2), guard(5, 1)] {
            assert!(!wrong.follows(Some(&last)), "{wrong:?}");
        }
        assert!(!guard(0, 0).follows(None));
        let copy = Guard {
            source_incarnation: "synthetic-copy".into(),
            ..guard(5, 2)
        };
        assert!(!copy.follows(Some(&last)));

        let through = |guard: Guard| Record::ClosedThrough { guard };
        let records = [through(guard(4, 2)), through(guard(6, 2))];
        assert_eq!(closed_through(&records), Some(Some(&guard(6, 2))));
        assert_eq!(closed_through(&[]), Some(None));
        assert_eq!(
            closed_through(&[through(guard(6, 2)), through(guard(4, 2))]),
            None
        );
        assert_eq!(closed_through(&[registered()]), None);
    }
}
