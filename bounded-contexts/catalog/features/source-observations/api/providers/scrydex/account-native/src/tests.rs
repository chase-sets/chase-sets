use crate::{Scrydex, Unread, account};
use serde_json::json;
use std::time::Duration;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::Instant,
};

/// A stand-in that answers once, and what it was asked.
async fn once(reply: String) -> (Scrydex, tokio::task::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}/", listener.local_addr().unwrap());
    let served = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            let mut byte = [0];
            stream.read_exact(&mut byte).await.unwrap();
            request.push(byte[0]);
        }
        stream.write_all(reply.as_bytes()).await.unwrap();
        String::from_utf8(request).unwrap().to_lowercase()
    });
    let scrydex = Scrydex::new(" key-1 ", "team-1", Some(&address)).unwrap();
    (scrydex, served)
}

fn reply(status: &str, headers: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(5)
}

const CARD: &str = "https://api.scrydex.com/onepiece/v1/cards/OP01-001?page=1&q=a%3Ab";

#[tokio::test]
async fn a_record_is_asked_for_with_the_key_and_the_team() {
    let (scrydex, served) = once(reply("200 OK", "", r#"{"data":{"id":"a"}}"#)).await;
    let read = scrydex.read(CARD, 1000, soon()).await.unwrap();
    assert_eq!(read, (json!({ "data": { "id": "a" } }), 19));
    let request = served.await.unwrap();
    let line = "get /api.scrydex.com/onepiece/v1/cards/op01-001?page=1&q=a%3ab http/1.1\r\n";
    assert!(request.starts_with(line), "{request}");
    for header in [
        "accept: application/json",
        "x-api-key: key-1",
        "x-team-id: team-1",
    ] {
        assert!(request.contains(&format!("\r\n{header}\r\n")), "{header}");
    }
}

#[tokio::test]
async fn nobody_else_is_sent_the_key() {
    let scrydex = Scrydex::new("key", "team", Some("http://127.0.0.1:9")).unwrap();
    for url in [
        "https://api.scrydex.com.example.test/onepiece/v1/cards",
        "https://example.test/api.scrydex.com/cards",
        "http://api.scrydex.com/onepiece/v1/cards",
        "https://api.scrydex.com:8443/onepiece/v1/cards",
        "https://name:word@api.scrydex.com/onepiece/v1/cards",
        "https://name@api.scrydex.com/onepiece/v1/cards",
        "onepiece/v1/cards",
        "",
    ] {
        let read = scrydex.read(url, 1000, soon()).await;
        assert_eq!(read, Err(Unread::Unasked), "{url}");
    }
    let away = reply("302 Found", "location: http://127.0.0.1:9/\r\n", "");
    let (scrydex, _) = once(away).await;
    let read = scrydex.read(CARD, 1000, soon()).await;
    assert!(matches!(read, Err(Unread::Refused(of)) if of.says.contains("HTTP 302")));
}

#[test]
fn only_this_machine_stands_in_for_scrydex() {
    for (address, is_taken) in [
        ("http://127.0.0.1:9", true),
        ("http://localhost:9/a/", true),
        ("http://[::1]:9/", true),
        ("https://127.0.0.1:9", false),
        ("http://127.0.0.1.example.test", false),
        ("http://user@127.0.0.1:9", false),
        ("http://127.0.0.1:9/?a=1", false),
        ("127.0.0.1:9", false),
        ("", false),
    ] {
        let taken = Scrydex::new("key", "team", Some(address)).is_some();
        assert_eq!(taken, is_taken, "{address}");
    }
    for (key, team) in [("", "team"), ("key", " "), ("a\nb", "team")] {
        assert!(Scrydex::new(key, team, None).is_none());
    }
    let scrydex = Scrydex::new("key", "team", None).unwrap();
    for url in [CARD, account::USAGE] {
        assert_eq!(scrydex.address(url).unwrap().as_str(), url);
    }
}

#[tokio::test]
async fn a_refusal_is_told_without_what_scrydex_wrote() {
    const NO_CREDITS: &str = "Scrydex reported credit exhaustion or payment-required state; provider details are redacted.";
    for (status, body, code, says) in [
        (
            "401 No",
            r#"{"x":"credit"}"#,
            "credential-invalid",
            "Scrydex rejected the redacted API credentials with HTTP 401.",
        ),
        (
            "403 No",
            r#"{"a":"credit"}"#,
            "adapter-authentication-failed",
            "Scrydex denied access with HTTP 403; verify redacted team, key, and plan readiness.",
        ),
        (
            "429 No",
            "credit",
            "provider-rate-limited",
            "Scrydex rate-limited the request with HTTP 429.",
        ),
        ("402 No", "", crate::EXHAUSTED, NO_CREDITS),
        (
            "404 No",
            r#"{"error":["No CREDITS"]}"#,
            crate::EXHAUSTED,
            NO_CREDITS,
        ),
        ("503 No", r#"{"Credit":1}"#, crate::EXHAUSTED, NO_CREDITS),
        (
            "503 No",
            "no credit",
            "provider-degraded",
            "Scrydex provider appears degraded with HTTP 503.",
        ),
        (
            "404 No",
            "{}",
            crate::FAILED,
            "Scrydex request failed with HTTP 404; provider response body is redacted.",
        ),
    ] {
        let (scrydex, _) = once(reply(status, "retry-after: 7.9\r\n", body)).await;
        let Err(Unread::Refused(refusal)) = scrydex.read(CARD, 1000, soon()).await else {
            panic!("{status} is no refusal");
        };
        assert_eq!((refusal.code, refusal.says.as_str()), (code, says));
        assert_eq!(refusal.retry_after, Some(7));
    }
}

#[tokio::test]
async fn an_answer_that_is_not_whole_is_none() {
    for (body, unread) in [
        ("", Unread::Garbled),
        ("{\"data\":", Unread::Garbled),
        ("[1,2,3,4,5,6]", Unread::Endless),
    ] {
        let (scrydex, _) = once(reply("200 OK", "", body)).await;
        assert_eq!(scrydex.read(CARD, 10, soon()).await, Err(unread));
    }
    let half = "HTTP/1.1 200 OK\r\ncontent-length: 9\r\nconnection: close\r\n\r\n{}";
    let (scrydex, _) = once(half.to_owned()).await;
    assert_eq!(scrydex.read(CARD, 10, soon()).await, Err(Unread::Cut));

    let silent = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", silent.local_addr().unwrap());
    let scrydex = Scrydex::new("key", "team", Some(&address)).unwrap();
    let until = Instant::now() + Duration::from_millis(50);
    assert_eq!(scrydex.read(CARD, 10, until).await, Err(Unread::Late));
}

#[tokio::test]
async fn a_check_goes_with_the_estimate_of_its_import() {
    let body = json!({ "data": { "credits_remaining": 900, "total_credits_consumed": 100,
        "overage_credits_consumed": 0, "period_start": "2020-01-01T00:00:00.000Z",
        "period_end": "2120-02-01T00:00:00.000Z" } });
    let (scrydex, served) = once(reply("200 OK", "", &body.to_string())).await;
    let seen = scrydex.live().await.unwrap();
    assert_eq!(seen.attempt_state, "checked");
    assert_eq!(
        (seen.remaining_credits, seen.used_credits),
        (Some(900.0), Some(100.0))
    );
    let told = account::planned(&seen);
    assert_eq!(told.check, "checked");
    let says = "Scrydex account usage check completed with redacted credit evidence.";
    assert_eq!(told.credits, Some(says));
    assert!(told.degraded.unwrap().contains("20-30 minutes"));
    let request = served.await.unwrap();
    assert!(request.starts_with("get /api.scrydex.com/account/v1/usage http/1.1\r\n"));

    for (status, body, says_credits, degraded) in [
        ("402 No", "", true, "credit exhaustion"),
        ("503 No", "", false, "HTTP 503"),
        ("200 OK", "{", false, "failed before returning"),
    ] {
        let (scrydex, _) = once(reply(status, "", body)).await;
        let seen = scrydex.live().await.unwrap();
        let told = account::planned(&seen);
        assert_eq!(told.check, "unavailable");
        assert_eq!(told.credits.is_some(), says_credits, "{status}");
        assert!(told.degraded.unwrap().contains(degraded), "{status}");
    }
}

#[test]
fn only_staging_and_production_keep_checks() {
    for environment in ["staging", "production"] {
        assert!(account::slot(environment).is_some());
    }
    for environment in ["preview", "runtime", ""] {
        assert!(account::slot(environment).is_none());
    }
}
