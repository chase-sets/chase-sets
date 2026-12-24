use super::*;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

/// Answers one call with `reply` and returns what the call sent.
async fn asked(reply: &str) -> (Result<i64, Error>, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let stripe = Stripe::new("fixture-key", Some(&base)).unwrap();
    let serve = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        // The client hangs up on a reply it refuses to read to its end.
        let _ = stream.write_all(reply.as_bytes()).await;
        let _ = stream.shutdown().await;
        String::from_utf8(request).unwrap()
    };
    tokio::join!(stripe.available_balance("usd"), serve)
}

fn reply(status: &str, body: &str) -> String {
    let length = body.len();
    format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
}

#[tokio::test]
async fn a_balance_is_asked_for_as_the_incumbent_asks() {
    let body = r#"{"available":[{"amount":-250,"currency":"usd"}]}"#;
    let (balance, request) = asked(&reply("200 OK", body)).await;
    assert_eq!(balance, Ok(-250));
    let request = request.to_ascii_lowercase();
    assert!(request.starts_with("get /v1/balance http/1.1\r\n"));
    // `fixture-key:` in base64.
    assert!(request.contains("\r\nauthorization: basic zml4dhvyzs1rzxk6\r\n"));
    assert!(request.contains(&format!("\r\nstripe-version: {VERSION}\r\n")));
}

#[tokio::test]
async fn anything_but_a_whole_reply_is_an_error() {
    let refused = r#"{"error":{"message":"Invalid API Key"}}"#;
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{";
    let long = " ".repeat(LARGEST_REPLY + 1);
    let elsewhere =
        "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:1/\r\nContent-Length: 0\r\n\r\n";
    for (text, error) in [
        (reply("401 Unauthorized", refused), Error::Refused(401)),
        (elsewhere.to_owned(), Error::Refused(302)),
        (reply("200 OK", "<html>"), Error::Unreadable),
        (reply("200 OK", "{}"), Error::Unreadable),
        (reply("200 OK", &long), Error::Unreadable),
        (cut.to_owned(), Error::Unreachable),
    ] {
        assert_eq!(asked(&text).await.0, Err(error));
    }
    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    };
    let stripe = Stripe::new("fixture-key", Some(&closed)).unwrap();
    let balance = stripe.available_balance("usd").await;
    assert_eq!(balance, Err(Error::Unreachable));
}

#[test]
fn only_the_currency_asked_for_counts() {
    let entry = |currency: &str, amount: Value| json!({ "currency": currency, "amount": amount });
    let balance = |entries: &[Value]| json!({ "available": entries, "pending": [] });
    let usd = |entries: &[Value]| available(&balance(entries), "usd");
    let five = entry("usd", json!(500));
    assert_eq!(usd(&[five.clone(), entry("usd", json!(-20))]), Some(480));
    assert_eq!(usd(&[five.clone(), entry("eur", json!(7))]), Some(500));
    assert_eq!(usd(&[entry("eur", json!(null))]), Some(0));
    assert_eq!(usd(&[]), Some(0));
    for wrong in [json!(null), json!("500"), json!(5.5)] {
        assert_eq!(usd(&[five.clone(), entry("usd", wrong)]), None);
    }
    let most = entry("usd", json!(i64::MAX));
    assert_eq!(usd(&[most, five.clone()]), None);
    // The incumbent throws on an entry that is null and passes over any other without a currency.
    assert_eq!(usd(&[five.clone(), json!(null)]), None);
    assert_eq!(usd(&[five.clone(), json!("usd"), json!({})]), Some(500));
    assert_eq!(available(&json!({ "available": {} }), "usd"), None);
    assert_eq!(available(&json!(null), "usd"), None);
}

#[test]
fn a_key_goes_only_to_an_https_origin_or_this_machine() {
    let taken = |base| Stripe::new("fixture-key", base).is_some();
    for base in [
        None,
        Some("https://api.stripe.com"),
        Some("https://stripe.example.test:8443/"),
        Some("http://localhost:12111"),
        Some("http://127.0.0.1:12111"),
        Some("http://[::1]:12111"),
    ] {
        assert!(taken(base), "{base:?}");
    }
    for base in [
        "",
        "api.stripe.com",
        "http://api.stripe.com",
        "http://localhost.example.test",
        "https://user@api.stripe.com",
        "https://:word@api.stripe.com",
        "https://api.stripe.com/v1",
        "https://api.stripe.com/?a=b",
        "https://api.stripe.com/#a",
        "file:///etc/hosts",
    ] {
        assert!(!taken(Some(base)), "{base}");
    }
    for key in ["", "a key", "a:key", "key\n", "k\u{e9}y"] {
        assert!(Stripe::new(key, None).is_none(), "{key:?}");
    }
}

#[test]
fn the_api_version_is_the_incumbent_s() {
    let registry: Value =
        serde_json::from_str(include_str!("../../../stripe-config/webhook-events.json")).unwrap();
    assert_eq!(registry["apiVersion"], VERSION);
    let gateway = include_str!("../../index.ts");
    assert!(gateway.contains(&format!("|| \"{LIVE}\"")));
    assert!(gateway.contains("stripeRequest<StripeBalanceResponse>(\"/v1/balance\", {"));
}
