use super::*;
use crate::google::*;
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const SETTINGS: Settings<'static> = Settings {
    account: "123456",
    data_source: "7890",
    country: "US",
    language: "en",
    feed_label: "US",
    secret_name: "fixture-credential",
};
const OFFER: &str = "cs-listing-lst_123";
/// `en~US~` and the offer, in base64.
const ID: &str = "ZW5-VVN-Y3MtbGlzdGluZy1sc3RfMTIz";

/// The head and the body of a request.
type Sent = (String, String);

/// Answers one request on each connection with the replies in turn, and keeps what was sent.
async fn answer(listener: TcpListener, replies: Vec<String>, sent: Arc<Mutex<Vec<Sent>>>) {
    for reply in replies {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let head = loop {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
            if let Some(end) = request.windows(4).position(|four| four == b"\r\n\r\n") {
                break end + 4;
            }
        };
        let text = String::from_utf8(request[..head].to_vec()).unwrap();
        let length = header(&text, "content-length").map_or(0, |length| length.parse().unwrap());
        while request.len() < head + length {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        let body = String::from_utf8(request[head..].to_vec()).unwrap();
        sent.lock().unwrap().push((text, body));
        // The client hangs up on a reply it refuses to read to its end.
        let _ = stream.write_all(reply.as_bytes()).await;
        let _ = stream.shutdown().await;
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(": ")?;
        key.eq_ignore_ascii_case(name).then_some(value)
    })
}

fn reply(status: &str, headers: &str, body: &str) -> String {
    let length = body.len();
    format!(
        "HTTP/1.1 {status}\r\n{headers}Content-Length: {length}\r\nConnection: close\r\n\r\n{body}"
    )
}

fn ok(body: Value) -> String {
    reply("200 OK", "", &body.to_string())
}

/// A signed-in account whose Google answers with these replies.
async fn stand_in(replies: &[String]) -> (Merchant, Arc<Mutex<Vec<Sent>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let until = Instant::now() + Duration::from_secs(60);
    let google = Google {
        http: client().unwrap(),
        sign_in: format!("{base}/token"),
        base,
        email: "sync@fixture.test".to_owned(),
        key: Vec::new(),
        token: Mutex::new(Some(("fixture-token".to_owned(), until))),
    };
    let sent = Arc::default();
    tokio::spawn(answer(listener, replies.to_vec(), Arc::clone(&sent)));
    let merchant = Merchant {
        account: Account::new(SETTINGS),
        google: Some(google),
    };
    (merchant, sent)
}

async fn asked(ask: Ask<'_>, replies: &[String]) -> (Answer, Vec<Sent>) {
    let (merchant, sent) = stand_in(replies).await;
    let answer = merchant.client(Mode::Live).unwrap().ask(ask).await;
    let sent = sent.lock().unwrap().clone();
    (answer, sent)
}

fn payload() -> Value {
    json!({
        "offerId": OFFER,
        "title": "Charizard \"4/102\"",
        "description": "Base Set unlimited raw card. \u{1f600}",
        "link": "https://www.chasesets.com/listings/charizard-lst-123",
        "imageLink": "https://assets.chasesets.com/cards/charizard.jpg",
        "priceAmount": "42.50",
        "currencyCode": "USD",
        "availability": "in stock",
        "condition": "used",
        "externalSellerId": "cs-account-acc_123",
        "targetCountry": "US",
        "contentLanguage": "en",
        "feedLabel": "US",
        "brand": "Pokemon",
        "gtin": "00012345678905",
        "productType": "Trading Cards > Pokemon",
        "productDetails": [{ "sectionName": "Product options", "attributeName": "Set", "attributeValue": "Base Set" }],
        "shipping": { "country": "US", "service": "Standard", "price": { "amount": "4.99", "currencyCode": "USD" } },
        "returnPolicyLabel": "chase-sets-standard-returns",
        "notSent": true,
    })
}

fn with(field: &str, value: Value) -> Value {
    let mut payload = payload();
    payload[field] = value;
    payload
}

#[tokio::test]
async fn each_question_is_one_request_and_its_answer_names_no_account() {
    let payload = payload();
    let sold_out = with("availability", json!("out of stock"));
    let name = format!("accounts/123456/productInputs/{ID}");
    let shown = format!("accounts/123456/products/{ID}");
    let done = json!({ "name": name, "product": shown });
    let source = "dataSource=accounts%2F123456%2FdataSources%2F7890";
    let hidden = "dataSource=accounts%2F%5Baccount%5D%2FdataSources%2F%5Bdata-source%5D";
    let mask = "updateMask=productAttributes.price%2CproductAttributes.availability&";
    let product = json!({
        "offerId": OFFER,
        "contentLanguage": "en",
        "feedLabel": "US",
        "productAttributes": {
            "title": "Charizard \"4/102\"",
            "description": "Base Set unlimited raw card. \u{1f600}",
            "link": "https://www.chasesets.com/listings/charizard-lst-123",
            "imageLink": "https://assets.chasesets.com/cards/charizard.jpg",
            "price": { "amountMicros": "42500000", "currencyCode": "USD" },
            "availability": "IN_STOCK",
            "condition": "USED",
            "brand": "Pokemon",
            "gtins": ["00012345678905"],
            "productTypes": ["Trading Cards > Pokemon"],
            "productDetails": [{ "sectionName": "Product options", "attributeName": "Set", "attributeValue": "Base Set" }],
            "shipping": [{
                "country": "US",
                "service": "Standard",
                "price": { "amountMicros": "4990000", "currencyCode": "USD" },
            }],
            "returnPolicyLabel": "chase-sets-standard-returns",
            "externalSellerId": "cs-account-acc_123",
            "targetCountry": "US",
        },
    });
    let changes = json!({
        "offerId": OFFER,
        "contentLanguage": "en",
        "feedLabel": "US",
        "productAttributes": {
            "price": { "amountMicros": "42500000", "currencyCode": "USD" },
            "availability": "OUT_OF_STOCK",
        },
    });
    for (ask, method, operation, resource, query, body) in [
        (
            Ask::Insert(&payload),
            "POST",
            "insert-product-input",
            "productInputs:insert".to_owned(),
            Some(""),
            Some(product),
        ),
        (
            Ask::Patch(OFFER, &sold_out),
            "PATCH",
            "patch-product-input",
            format!("productInputs/{ID}"),
            Some(mask),
            Some(changes),
        ),
        (
            Ask::Delete(OFFER),
            "DELETE",
            "delete-product-input",
            format!("productInputs/{ID}"),
            Some(""),
            None,
        ),
        (
            Ask::Status(OFFER),
            "GET",
            "get-processed-product",
            format!("products/{ID}"),
            None,
            None,
        ),
    ] {
        let (answer, sent) = asked(ask, &[ok(done.clone())]).await;
        let [(head, given)] = &sent[..] else {
            panic!("{operation}: {} requests", sent.len())
        };
        let query = |source: &str| query.map_or(String::new(), |q| format!("?{q}{source}"));
        let line = format!(
            "{method} /products/v1/accounts/123456/{resource}{} HTTP/1.1",
            query(source)
        );
        assert_eq!(head.lines().next(), Some(line.as_str()));
        assert_eq!(header(head, "authorization"), Some("Bearer fixture-token"));
        assert_eq!(header(head, "content-type"), Some("application/json"));
        assert_eq!(serde_json::from_str(given).ok(), body, "{operation}");

        let Answer::Success(answer) = answer else {
            panic!("{operation}: {answer:?}")
        };
        let base = format!("http://{}", header(head, "host").unwrap());
        let mut request = json!({
            "method": method,
            "operation": operation,
            "url": format!("{base}/products/v1/accounts/[account]/{resource}{}", query(hidden)),
        });
        if let Ask::Patch(..) = ask {
            request["updateMask"] =
                json!(["productAttributes.price", "productAttributes.availability"]);
        }
        let mut expected = json!({
            "status": "success",
            "operation": operation,
            "request": request,
            "attempts": 1,
            "productInputName": format!("accounts/[account]/productInputs/{ID}"),
            "productName": format!("accounts/[account]/products/{ID}"),
        });
        if let Ask::Status(_) = ask {
            expected["diagnostics"] = json!({
                "productName": format!("accounts/[account]/products/{ID}"),
                "destinationStatuses": [],
                "issues": [],
            });
        }
        assert_eq!(answer, expected);
    }
}

#[tokio::test]
async fn what_google_made_of_a_product_is_read_field_by_field() {
    let status = json!({
        "name": "accounts/123456/products/1",
        "productStatus": {
            "destinationStatuses": [{ "reportingContext": "SHOPPING_ADS", "approvedCountries": ["US"] }, 7],
            "itemLevelIssues": [
                {
                    "code": "price_mismatch",
                    "severity": "DISAPPROVED",
                    "resolution": " ",
                    "attribute": "price",
                    "reportingContext": "SHOPPING_ADS",
                    "description": "Account 123456",
                    "detail": 4,
                    "documentation": "https://support.google.com/",
                    "applicableCountries": ["US", 1, "CA"],
                },
                null,
            ],
        },
    });
    let (answer, _) = asked(Ask::Status(OFFER), &[ok(status)]).await;
    let Answer::Success(answer) = answer else {
        panic!("{answer:?}")
    };
    let named = "accounts/[account]/products/1";
    assert_eq!(
        (&answer["productInputName"], &answer["productName"]),
        (&json!(named), &json!(named))
    );
    assert_eq!(
        answer["diagnostics"],
        json!({
            "productName": named,
            "destinationStatuses": [{ "reportingContext": "SHOPPING_ADS", "approvedCountries": ["US"] }, 7],
            "issues": [
                {
                    "code": "price_mismatch",
                    "severity": "DISAPPROVED",
                    "resolution": null,
                    "attribute": "price",
                    "reportingContext": "SHOPPING_ADS",
                    "description": "Account 123456",
                    "detail": null,
                    "documentation": "https://support.google.com/",
                    "applicableCountries": ["US", "CA"],
                },
                {
                    "code": null, "severity": null, "resolution": null, "attribute": null, "reportingContext": null,
                    "description": null, "detail": null, "documentation": null, "applicableCountries": [],
                },
            ],
        })
    );
    // Accepted, without a word of it.
    for body in ["", " \n", "[]", "7", "<html>", "{\"productStatus\":[]}"] {
        let (answer, _) = asked(Ask::Status(OFFER), &[reply("200 OK", "", body)]).await;
        let Answer::Success(answer) = answer else {
            panic!("{body}: {answer:?}")
        };
        let nothing = json!({ "productName": "", "destinationStatuses": [], "issues": [] });
        assert_eq!(answer["diagnostics"], nothing, "{body}");
        assert_eq!(answer["productName"], Value::Null, "{body}");
    }
}

#[tokio::test]
async fn a_refusal_says_why_without_naming_the_account() {
    let wordy = json!({
        "error": {
            "status": " INVALID-Argument! ",
            "code": 400,
            "message": "accounts/123456 dataSources/7890 rejected fixture-credential",
            "details": [{ "reason": "bad account 123456", "7890": [1, null, "7890"] }],
        },
    });
    let wordy = wordy.to_string();
    let id = "X-Google-Request-Id: req_2\r\nX-Request-Id: req_1\r\n";
    for (status, headers, body, code, message, request_id, details) in [
        (
            "400 Bad Request",
            id,
            wordy.as_str(),
            "invalid_argument",
            "accounts/[account] dataSources/[data-source] rejected [credential-secret]",
            Some("req_1"),
            Some(
                json!([{ "reason": "bad account [account]", "7890": [1, null, "[data-source]"] }]),
            ),
        ),
        (
            "404 Not Found",
            "X-Google-Request-Id: req_2\r\n",
            r#"{"code":"NOT_FOUND","error":"gone","message":"  "}"#,
            "not_found",
            "Not Found",
            Some("req_2"),
            None,
        ),
        ("403 Forbidden", "", "", "http_403", "Forbidden", None, None),
        (
            "401 Unauthorized",
            "",
            "<p>123456</p>",
            "http_401",
            "<p>[account]</p>",
            None,
            None,
        ),
        (
            "302 Found",
            "Location: http://127.0.0.1:1/\r\n",
            r#"{"error":[],"details":[]}"#,
            "http_302",
            "Found",
            None,
            None,
        ),
    ] {
        let (answer, sent) = asked(Ask::Delete(OFFER), &[reply(status, headers, body)]).await;
        assert_eq!(sent.len(), 1, "{status}");
        let Answer::Failure(answer) = answer else {
            panic!("{status}: {answer:?}")
        };
        let mut error = json!({
            "code": code,
            "message": message,
            "httpStatus": status[..3].parse::<u16>().unwrap(),
            "retryable": false,
            "providerRequestId": request_id,
        });
        if let Some(details) = details {
            error["details"] = details;
        }
        assert_eq!(answer["error"], error, "{status}");
        assert_eq!(answer["status"], "permanent-failure");
        assert_eq!(answer["operation"], "delete-product-input");
        assert_eq!(answer["request"]["method"], "DELETE");
        assert_eq!(answer["attempts"], 1);
    }
}

#[tokio::test]
async fn a_passing_refusal_is_asked_again_twice_with_longer_waits() {
    let busy = |status: &str| reply(status, "", r#"{"error":{"status":"UNAVAILABLE"}}"#);
    let started = Instant::now();
    let replies = [
        busy("503 Service Unavailable"),
        busy("429 Too Many Requests"),
        ok(json!({})),
    ];
    let (answer, sent) = asked(Ask::Insert(&payload()), &replies).await;
    let Answer::Success(answer) = answer else {
        panic!("{answer:?}")
    };
    assert_eq!((&answer["attempts"], sent.len()), (&json!(3), 3));
    assert!(sent.windows(2).all(|two| two[0] == two[1]));
    assert!(started.elapsed() >= WAIT + 2 * WAIT);

    let replies = [
        busy("500 Internal Server Error"),
        busy("408 Request Timeout"),
        busy("504 Gateway Timeout"),
        ok(json!({})),
    ];
    let (answer, sent) = asked(Ask::Insert(&payload()), &replies).await;
    let Answer::Failure(answer) = answer else {
        panic!("{answer:?}")
    };
    assert_eq!((&answer["attempts"], sent.len()), (&json!(3), 3));
    assert_eq!(answer["status"], "transient-failure");
    assert_eq!(
        answer["error"],
        json!({
            "code": "unavailable",
            "message": "Gateway Timeout",
            "httpStatus": 504,
            "retryable": true,
            "providerRequestId": null,
        })
    );
    assert_eq!(LONGEST, (ATTEMPTS + 1) * LIMIT + 3 * WAIT);
}

#[tokio::test]
async fn a_question_without_a_whole_reply_is_an_exception_and_is_not_repeated() {
    let gone = |reason: &str| Answer::Exception(reason.to_owned());
    let (answer, sent) = asked(Ask::Delete(OFFER), &[String::new(), ok(json!({}))]).await;
    assert_eq!((answer, sent.len()), (gone("fetch failed"), 1));
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    let (answer, sent) = asked(Ask::Delete(OFFER), &[cut, ok(json!({}))]).await;
    assert_eq!((answer, sent.len()), (gone("terminated"), 1));
    let long = reply("200 OK", "", &" ".repeat(LARGEST_REPLY + 1));
    let (answer, _) = asked(Ask::Delete(OFFER), &[long]).await;
    assert_eq!(answer, gone("Google Merchant reply is too large."));
}

#[tokio::test]
async fn a_dry_run_and_a_sync_that_is_off_send_nothing() {
    let payload = payload();
    let bad = with("priceAmount", json!("free"));
    let asks = [
        Ask::Insert(&payload),
        Ask::Patch(OFFER, &payload),
        Ask::Delete(OFFER),
        Ask::Status(OFFER),
    ];
    let (live, sent) = stand_in(&[ok(json!({}))]).await;
    let dry = Merchant::dry_run(SETTINGS).unwrap();
    assert_eq!((live.mode(), dry.mode()), (Mode::Live, Mode::DryRun));
    for merchant in [&live, &dry] {
        let client = merchant.client(Mode::DryRun).unwrap();
        for ask in asks {
            assert_eq!(client.ask(ask).await, Answer::DryRun);
        }
        // What could not be sent fails in a dry run too.
        let reason = "Invalid Google Merchant money amount: free".to_owned();
        for ask in [Ask::Insert(&bad), Ask::Patch(OFFER, &bad)] {
            assert_eq!(client.ask(ask).await, Answer::Exception(reason.clone()));
        }
    }
    assert!(dry.client(Mode::Live).is_none());

    let off = Merchant::off();
    assert_eq!(off.mode(), Mode::DryRun);
    for mode in [Mode::DryRun, Mode::Live] {
        let client = off.client(mode).unwrap();
        for (ask, method) in asks.into_iter().zip(["POST", "PATCH", "DELETE", "GET"]) {
            let refused = json!({
                "status": "permanent-failure",
                "operation": ask.operation(),
                "request": { "operation": ask.operation(), "method": method, "url": "google-merchant-sync-disabled" },
                "attempts": 0,
                "error": {
                    "code": "google_merchant_sync_disabled",
                    "message": "Google Merchant sync is disabled.",
                    "httpStatus": null,
                    "retryable": false,
                    "providerRequestId": null,
                },
            });
            assert_eq!(client.ask(ask).await, Answer::Failure(refused));
        }
    }
    tokio::task::yield_now().await;
    assert!(sent.lock().unwrap().is_empty());
}

#[test]
fn a_product_has_only_what_its_payload_says() {
    let least = json!({ "offerId": "o", "priceAmount": " 1 ", "currencyCode": "USD" });
    let sent = json!({
        "offerId": "o",
        "productAttributes": {
            "price": { "amountMicros": "1000000", "currencyCode": "USD" },
            "availability": "IN_STOCK",
        },
    });
    assert_eq!(product(&least), Ok(sent));
    let attribute = |field: &str, value: Value, attribute: &str| {
        let mut product = product(&with(field, value)).unwrap();
        product["productAttributes"][attribute].take()
    };
    for (field, value, name, expected) in [
        ("condition", json!("new"), "condition", json!("NEW")),
        ("condition", json!("refurbished"), "condition", json!(null)),
        (
            "availability",
            json!("preorder"),
            "availability",
            json!("IN_STOCK"),
        ),
        ("gtin", json!(""), "gtins", json!(null)),
        ("productType", json!(null), "productTypes", json!(null)),
        (
            "identifierExists",
            json!(false),
            "identifierExists",
            json!(false),
        ),
        ("mpn", json!("BS-4"), "mpn", json!("BS-4")),
        (
            "googleProductCategory",
            json!("6997"),
            "googleProductCategory",
            json!("6997"),
        ),
        ("shipping", json!(null), "shipping", json!(null)),
        (
            "shipping",
            json!({ "country": "US", "price": null }),
            "shipping",
            json!([{ "country": "US" }]),
        ),
        (
            "shipping",
            json!({ "country": "US", "price": { "amount": "0" } }),
            "shipping",
            json!([{ "country": "US", "price": { "amountMicros": "0" } }]),
        ),
    ] {
        assert_eq!(
            attribute(field, value.clone(), name),
            expected,
            "{field} {value}"
        );
    }
    let free = json!({ "country": "US", "price": { "amount": "free", "currencyCode": "USD" } });
    let reason = "Invalid Google Merchant money amount: free".to_owned();
    assert_eq!(product(&with("shipping", free)), Err(reason));
}

#[test]
fn an_amount_is_told_in_millionths() {
    for (amount, expected) in [
        ("42.50", Some("42500000")),
        ("0", Some("0")),
        ("000.000000", Some("0")),
        ("007.1", Some("7100000")),
        ("0.000001", Some("1")),
        (" 5 ", Some("5000000")),
        (
            "98765432109876543210.12",
            Some("98765432109876543210120000"),
        ),
        ("", None),
        (".5", None),
        ("5.", None),
        ("1.0000001", None),
        ("1.2.3", None),
        ("-1", None),
        ("1e3", None),
        ("1,000", None),
        ("\u{661}", None),
    ] {
        assert_eq!(micros(amount).as_deref(), expected, "{amount:?}");
    }
}

#[tokio::test]
async fn a_token_is_asked_for_once_and_kept_until_shortly_before_it_ends() {
    let minutes = |minutes: u64| Duration::from_secs(minutes * 60);
    for (body, used_for) in [
        (
            json!({ "access_token": "t", "expires_in": 3599 }),
            minutes(55) - Duration::from_secs(1),
        ),
        (json!({ "access_token": "t" }), minutes(55)),
        (
            json!({ "access_token": "t", "expires_in": 300 }),
            Duration::ZERO,
        ),
        (
            json!({ "access_token": "t", "expires_in": "soon" }),
            Duration::ZERO,
        ),
    ] {
        let (merchant, sent) = stand_in(&[ok(body.clone())]).await;
        let traded = merchant.google.as_ref().unwrap().exchange("a.b-_.c").await;
        assert_eq!(traded, Ok(("t".to_owned(), used_for)), "{body}");
        let sent = sent.lock().unwrap();
        let [(head, form)] = &sent[..] else {
            panic!("{} requests", sent.len())
        };
        assert!(head.starts_with("POST /token HTTP/1.1\r\n"));
        assert_eq!(
            header(head, "content-type"),
            Some("application/x-www-form-urlencoded")
        );
        assert_eq!(header(head, "authorization"), None);
        assert_eq!(
            form,
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=a.b-_.c"
        );
    }

    let kept = |merchant: &Merchant| {
        let google = merchant.google.as_ref().unwrap();
        let token = google.token.lock().unwrap();
        token.as_ref().map(|(token, _)| token.clone())
    };
    let delete = async |merchant: &Merchant| {
        let client = merchant.client(Mode::Live).unwrap();
        client.ask(Ask::Delete(OFFER)).await
    };
    let refused = reply("401 Unauthorized", "", "");
    let (merchant, sent) = stand_in(&[ok(json!({})), refused]).await;
    delete(&merchant).await;
    assert_eq!(kept(&merchant).as_deref(), Some("fixture-token"));
    // Google no longer takes it, so the next question signs in anew, here without a key to do it.
    delete(&merchant).await;
    assert_eq!(kept(&merchant), None);
    let unsigned = Answer::Exception("Google Merchant credential cannot sign.".to_owned());
    assert_eq!(delete(&merchant).await, unsigned);
    assert_eq!(sent.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn a_refused_sign_in_tells_nothing_but_a_plain_code() {
    for (status, body, reason) in [
        (
            "400 Bad Request",
            r#"{"error":"invalid_grant","error_description":"Invalid JWT a.b.c"}"#,
            "Google Merchant credential exchange failed: invalid_grant",
        ),
        (
            "400 Bad Request",
            r#"{"error":"a.b.c is no JWT"}"#,
            "Google Merchant credential exchange failed: token_request_failed",
        ),
        (
            "503 Service Unavailable",
            "a.b.c",
            "Google Merchant credential exchange failed: token_request_failed",
        ),
        (
            "200 OK",
            r#"{"access_token":""}"#,
            "Google Merchant credential exchange did not return an access token.",
        ),
    ] {
        let (merchant, sent) = stand_in(&[reply(status, "", body)]).await;
        let traded = merchant.google.as_ref().unwrap().exchange("a.b.c").await;
        assert_eq!(traded, Err(reason.to_owned()));
        assert_eq!(sent.lock().unwrap().len(), 1);
    }
}

#[test]
fn a_token_goes_only_to_an_https_address_or_this_machine() {
    for right in [
        LIVE,
        SIGN_IN,
        "http://localhost:1",
        "http://127.0.0.1:1/token",
        "http://[::1]:1",
    ] {
        assert!(reachable(right), "{right}");
    }
    for wrong in [
        "",
        "merchantapi.googleapis.com",
        "http://merchantapi.googleapis.com",
        "http://localhost.example.test",
        "https://user@merchantapi.googleapis.com",
        "https://:word@merchantapi.googleapis.com",
        "https://merchantapi.googleapis.com/?a=b",
        "https://merchantapi.googleapis.com/#a",
        "file:///etc/hosts",
    ] {
        assert!(!reachable(wrong), "{wrong}");
    }
}

#[test]
fn only_a_reference_to_a_record_approves_a_live_sync() {
    for right in [
        "GOOGLE-SHOPPING-SYNC-APPROVAL-2026-06-04",
        " OPS-41\n",
        "LAUNCH-001",
        "tickets",
        "\u{1f600}\u{1f600}\u{1f600}",
        "\u{85}ticket",
    ] {
        assert!(Approval::recorded(right).is_some(), "{right:?}");
    }
    for wrong in ["", " ", "OPS-4", " OPS-4 ", "\u{feff}ticket\u{feff}"] {
        assert!(Approval::recorded(wrong).is_none(), "{wrong:?}");
    }
    for placeholder in PLACEHOLDERS {
        for wrong in [
            placeholder.to_owned(),
            placeholder.to_uppercase(),
            format!("\t{placeholder}  "),
        ] {
            assert!(Approval::recorded(&wrong).is_none(), "{wrong:?}");
        }
    }
}

#[test]
fn settings_and_credentials_no_request_can_carry_are_refused() {
    let usable = |change: fn(&mut Settings<'static>)| {
        let mut settings = SETTINGS;
        change(&mut settings);
        Merchant::dry_run(settings).is_some()
    };
    assert!(usable(|_| {}));
    assert!(usable(|s| s.language = "en-US"));
    assert!(usable(|s| s.country = "CA"));
    let wrong: [fn(&mut Settings<'static>); 16] = [
        |s| s.account = "",
        |s| s.account = "12/34",
        |s| s.account = "[account]",
        |s| s.data_source = "",
        |s| s.data_source = "a b",
        |s| s.country = "",
        |s| s.country = "us",
        |s| s.country = "USA",
        |s| s.language = "",
        |s| s.language = "en~US",
        |s| s.language = "EN",
        |s| s.language = "en-us",
        |s| s.language = "en-",
        |s| s.feed_label = "",
        |s| s.feed_label = "\u{dc}S",
        |s| s.secret_name = "",
    ];
    for (at, wrong) in wrong.into_iter().enumerate() {
        assert!(!usable(wrong), "{at}");
    }

    let pem = |key: &str| format!("-----BEGIN PRIVATE KEY-----{key}-----END PRIVATE KEY-----\n");
    for key in ["\nAQID\nBA==\n", "\\nAQID\\nBA==\\n"] {
        assert_eq!(pkcs8(&pem(key)), Some(vec![1, 2, 3, 4]), "{key}");
    }
    assert_eq!(pkcs8("AQIDBA=="), None);
    let credential = |key: &str| json!({ "client_email": "a@b.test", "private_key": key });
    let approval = Approval::recorded("OPS-41").unwrap();
    for credential in [
        String::new(),
        "[]".to_owned(),
        json!({ "client_email": "a@b.test" }).to_string(),
        credential("AQIDBA==").to_string(),
        credential(&pem("\nAQIDBA==\n")).to_string(),
    ] {
        assert!(
            Merchant::live(SETTINGS, approval, &credential, None).is_none(),
            "{credential}"
        );
    }
    for mode in [Mode::DryRun, Mode::Live] {
        assert_eq!(Mode::named(mode.name()), Some(mode));
    }
    assert_eq!(Mode::named("Live"), None);
}

#[test]
fn the_incumbent_still_asks_this_way() {
    let client = include_str!("../../index.ts");
    let statuses = PASSING.map(|status| status.to_string()).join(", ");
    for kept in [
        format!("defaultBaseUrl = \"{LIVE}\";"),
        format!("defaultMaxAttempts = {ATTEMPTS};"),
        format!("defaultRetryBaseDelayMs = {};", WAIT.as_millis()),
        format!("retryableStatuses = new Set([{statuses}]);"),
        format!("throw new Error(\"{DRY_RUN_ONLY}\");"),
    ]
    .iter()
    .map(String::as_str)
    .chain([
        "await this.sleep(this.retryBaseDelayMs * 2 ** (attempt - 1));",
        "`${this.baseUrl}/products/v1/${accountName(enabledConfig)}/productInputs:insert`",
        "`${this.baseUrl}/products/v1/${this.buildProductInputName(offerId)}`",
        "`${this.baseUrl}/products/v1/${this.buildProductName(offerId)}`",
        "    url.searchParams.set(\"updateMask\", updateMask.join(\",\"));
    url.searchParams.set(\"dataSource\", dataSourceName(enabledConfig));",
        "const value = `${contentLanguage}~${feedLabel}~${offerId}`;",
        "/^\\d+(\\.\\d{1,6})?$/.test(trimmed)",
        "value === \"out of stock\" ? \"OUT_OF_STOCK\" : \"IN_STOCK\"",
        "stringOrNull(errorRecord.status) ?? stringOrNull(errorRecord.code) ?? `http_${httpStatus}`",
        "response.headers.get(\"x-request-id\") ?? response.headers.get(\"x-google-request-id\")",
    ]) {
        assert!(client.contains(kept), "{kept}");
    }
    let sign_in = include_str!("../../auth.ts");
    for kept in [
        &format!("defaultScope = \"{SCOPE}\";"),
        &format!("defaultTokenUri = \"{SIGN_IN}\";"),
        "jwtGrantType = \"urn:ietf:params:oauth:grant-type:jwt-bearer\";",
        "refreshSkewMs = 5 * 60 * 1000;",
        "Number(body.expires_in ?? 3600)",
        "    iss: input.clientEmail,
    scope: input.scope,
    aud: input.tokenUri,
    exp: issuedAt + 3600,
    iat: issuedAt,
  };",
    ] {
        assert!(sign_in.contains(kept), "{kept}");
    }
    let config = include_str!("../../config.ts");
    let placeholders = PLACEHOLDERS.join("|").replace('/', "\\/");
    for kept in [
        &format!("  /^(?:{placeholders})$/i;"),
        "  const normalized = value.trim();
  return normalized.length >= 6 && !PLACEHOLDER_PRODUCTION_SYNC_APPROVAL_REFERENCE_PATTERN.test(normalized);",
        "if (!/^[A-Z]{2}$/.test(input.targetCountry)) {",
        "if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(input.contentLanguage)) {",
        "if (productionSyncApprovalReference && !isValidProductionSyncApprovalReference(productionSyncApprovalReference)) {",
        "if (!input.dryRun && !productionSyncApprovalReference) {",
    ] {
        assert!(config.contains(kept), "{kept}");
    }
}
