use super::*;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

/// What is answered to one request, and the request.
async fn asked(reply: String) -> (Outcome, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}/account/v1/", listener.local_addr().unwrap());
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
    let outcome = scrydex.check().await;
    (outcome, served.await.unwrap())
}

fn reply(status: &str, headers: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    )
}

/// The code, the words and what is said of the credits.
fn why(outcome: Outcome) -> (String, String, bool, Option<u64>) {
    let CompletedUsage::Unavailable {
        code,
        degraded_diagnostic,
        credit_diagnostic,
    } = outcome.usage
    else {
        panic!("it was checked");
    };
    let of_credits = credit_diagnostic.is_some();
    (
        code.unwrap(),
        degraded_diagnostic.unwrap(),
        of_credits,
        outcome.retry_after,
    )
}

#[tokio::test]
async fn an_account_is_asked_for_once_with_its_key_and_its_team() {
    let body = json!({ "data": { "credits_remaining": 900, "total_credits_consumed": 100,
        "overage_credits_consumed": 0, "period_start": "2020-01-01T00:00:00.000Z",
        "period_end": "2120-02-01T00:00:00.000Z" } });
    let (outcome, request) = asked(reply("200 OK", "", &body.to_string())).await;
    let CompletedUsage::Checked(checked) = outcome.usage else {
        panic!("it was not checked");
    };
    assert_eq!(checked.remaining_credits, Some(900));
    assert_eq!(checked.used_credits, Some(100));
    assert!(request.starts_with("get /account/v1/usage http/1.1\r\n"));
    for header in [
        "accept: application/json",
        "x-api-key: key-1",
        "x-team-id: team-1",
    ] {
        assert!(request.contains(&format!("\r\n{header}\r\n")), "{header}");
    }
}

#[tokio::test]
async fn a_refusal_is_told_without_what_scrydex_wrote() {
    for (status, body, code, of_credits) in [
        ("401 No", r#"{"x":"credit"}"#, "credential-invalid", false),
        ("403 No", "{}", "adapter-authentication-failed", false),
        ("429 No", "credit", "provider-rate-limited", false),
        ("402 No", "", EXHAUSTED, true),
        ("400 No", r#"{"error":["No CREDITS"]}"#, EXHAUSTED, true),
        ("503 No", r#"{"Credit":1}"#, EXHAUSTED, true),
        ("503 No", "no credit", "provider-degraded", false),
        ("404 No", "{}", "provider-request-failed", false),
    ] {
        let (outcome, _) = asked(reply(status, "retry-after: 7.9\r\n", body)).await;
        let (told, says, credits, after) = why(outcome);
        assert_eq!((told.as_str(), credits), (code, of_credits), "{status}");
        assert_eq!(after, Some(7));
        assert!(says.starts_with("Scrydex "), "{says}");
        assert!(!says.contains("No"), "{says}");
    }
    // It is not followed.
    let away = reply("302 Found", "location: http://127.0.0.1:1/\r\n", "");
    let (code, says, ..) = why(asked(away).await.0);
    assert_eq!(code, "provider-request-failed");
    assert!(says.contains("HTTP 302"));
}

#[tokio::test]
async fn an_answer_that_cannot_be_read_is_a_failed_check() {
    let long = "9".repeat(LARGEST + 1);
    for body in ["", "{\"data\":", long.as_str()] {
        let (outcome, _) = asked(reply("200 OK", "retry-after: 5\r\n", body)).await;
        let failed = (
            "provider-degraded".to_owned(),
            FAILED.to_owned(),
            false,
            None,
        );
        assert_eq!(why(outcome), failed);
    }
    let nobody = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", nobody.local_addr().unwrap());
    drop(nobody);
    let scrydex = Scrydex::new("key", "team", Some(&address)).unwrap();
    assert_eq!(why(scrydex.check().await).0, "provider-degraded");
}

#[test]
fn only_this_machine_stands_in_for_scrydex() {
    for (address, is_taken) in [
        ("http://127.0.0.1:9/account/v1", true),
        ("http://localhost:9", true),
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
    assert_eq!(
        Scrydex::new("key", "team", None).unwrap().usage.as_str(),
        "https://api.scrydex.com/account/v1/usage"
    );
    for (key, team) in [(" ", "team"), ("key", ""), ("a\nb", "team")] {
        assert!(Scrydex::new(key, team, None).is_none());
    }
}

#[test]
fn it_waits_as_long_as_scrydex_asks() {
    let now = 1_767_225_600_000; // 2026-01-01T00:00:00Z
    for (header, seconds) in [
        ("120", Some(120)),
        (" 0.9 ", Some(0)),
        ("Thu, 01 Jan 2026 00:01:30 GMT", Some(90)),
        ("Wed, 31 Dec 2025 23:59:00 GMT", Some(0)),
        ("soon", None),
        ("", None),
        ("inf", None),
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, HeaderValue::from_str(header).unwrap());
        assert_eq!(retry_after(&headers, now), seconds, "{header:?}");
    }
    assert_eq!(retry_after(&HeaderMap::new(), now), None);
}
