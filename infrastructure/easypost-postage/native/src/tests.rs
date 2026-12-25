use super::*;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

/// Answers one request with each reply in turn, and returns what was sent.
async fn answer(listener: TcpListener, replies: Vec<String>) -> Vec<String> {
    let mut requests = Vec::new();
    for reply in replies {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        // The client hangs up on a reply it refuses to read to its end.
        let _ = stream.write_all(reply.as_bytes()).await;
        let _ = stream.shutdown().await;
        requests.push(String::from_utf8(request).unwrap());
    }
    requests
}

async fn stand_in() -> (EasyPost, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v2", listener.local_addr().unwrap());
    let easypost = EasyPost::new("fixture-key", Some(&base), Mode::Test).unwrap();
    (easypost, listener)
}

async fn refunded(replies: &[String]) -> (Result<Refund, Error>, Vec<String>) {
    let (easypost, listener) = stand_in().await;
    let (refund, requests) =
        tokio::join!(easypost.refund("shp_1"), answer(listener, replies.to_vec()));
    let first = |request: &String| request.lines().next().unwrap().to_owned();
    (refund, requests.iter().map(first).collect())
}

const KEY: &str = "return-shipment:rsh_1:purchase-label";

async fn purchased(replies: &[String]) -> (Result<Option<Label>, Error>, Vec<String>) {
    let (easypost, listener) = stand_in().await;
    tokio::join!(easypost.purchased(KEY), answer(listener, replies.to_vec()))
}

fn reply(status: &str, body: &str) -> String {
    let length = body.len();
    format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
}

fn shipment(refund_status: Value) -> String {
    reply(
        "200 OK",
        &json!({ "id": "shp_1", "refund_status": refund_status }).to_string(),
    )
}

fn stands(status: RefundStatus) -> Result<Refund, Error> {
    Ok(Refund {
        status,
        reference: Some("shp_1".to_owned()),
    })
}

const READ: &str = "GET /v2/shipments/shp_1 HTTP/1.1";
const ASK: &str = "POST /v2/shipments/shp_1/refund HTTP/1.1";

#[tokio::test]
async fn a_refund_already_asked_for_is_not_asked_for_again() {
    for (text, status) in [
        ("submitted", RefundStatus::Submitted),
        ("refunded", RefundStatus::Refunded),
        ("rejected", RefundStatus::Rejected),
        ("not_applicable", RefundStatus::Rejected),
    ] {
        let (refund, requests) = refunded(&[shipment(json!(text))]).await;
        assert_eq!((refund, requests), (stands(status), vec![READ.to_owned()]));
    }
}

#[tokio::test]
async fn a_refund_is_asked_for_once_and_a_refusal_is_checked_against_what_stands() {
    let none = || shipment(json!(null));
    let refusal = |status| reply(status, r#"{"error":{"message":"2 Market St"}}"#);
    let (refund, requests) = refunded(&[none(), shipment(json!("submitted"))]).await;
    assert_eq!(refund, stands(RefundStatus::Submitted));
    assert_eq!(requests, [READ, ASK]);

    let twice = [
        none(),
        refusal("422 Unprocessable Entity"),
        shipment(json!("submitted")),
    ];
    let (refund, requests) = refunded(&twice).await;
    assert_eq!(refund, stands(RefundStatus::Submitted));
    assert_eq!(requests, [READ, ASK, READ]);
    assert_eq!(requests.len(), REFUND_REQUESTS as usize);

    let refused = [none(), refusal("422 Unprocessable Entity"), none()];
    let rejected = Refund {
        status: RefundStatus::Rejected,
        reference: None,
    };
    assert_eq!(refunded(&refused).await.0, Ok(rejected));

    let failed = [none(), refusal("500 Internal Server Error"), none()];
    assert_eq!(refunded(&failed).await.0, Err(Error::Refused(500)));
    // Accepted, without saying how it stands: the next try reads it.
    assert_eq!(refunded(&[none(), none()]).await.0, Err(Error::Unreadable));
    let unread = [refusal("404 Not Found")];
    assert_eq!(refunded(&unread).await.0, Err(Error::Refused(404)));
}

#[tokio::test]
async fn a_purchase_is_looked_up_by_its_key() {
    let bought = json!({
        "id": "shp_1",
        "mode": "production",
        "tracking_code": "9400",
        "postage_label": { "id": "pl_1", "label_pdf_url": "https://a.test/1.pdf", "label_url": "https://a.test/1.png" },
        "selected_rate": { "carrier": "USPS", "service": "First", "rate": "5.29", "currency": "USD" },
    });
    let (label, requests) = purchased(&[reply("200 OK", &bought.to_string())]).await;
    let label = label.unwrap().unwrap();
    assert_eq!(
        (label.mode, label.amount_cents),
        (Mode::Production, Some(529))
    );
    assert_eq!(label.document_url, "https://a.test/1.pdf");
    assert_eq!(
        (label.label_id.as_str(), label.tracking.as_str()),
        ("pl_1", "9400")
    );
    assert_eq!(requests.len(), 1);
    let request = requests[0].to_ascii_lowercase();
    assert!(
        request
            .starts_with("get /v2/shipments/return-shipment%3arsh_1%3apurchase-label http/1.1\r\n")
    );
    // `fixture-key:` in base64.
    assert!(request.contains("\r\nauthorization: basic zml4dhvyzs1rzxk6\r\n"));

    for (status, body, error) in [
        ("401 Unauthorized", "{}", Error::Refused(401)),
        ("302 Found", "", Error::Refused(302)),
        ("200 OK", "<html>", Error::Unreadable),
        ("200 OK", "{}", Error::Unreadable),
        ("200 OK", r#"{"id":7}"#, Error::Unreadable),
        ("200 OK", &" ".repeat(LARGEST_REPLY + 1), Error::Unreadable),
    ] {
        assert_eq!(purchased(&[reply(status, body)]).await.0, Err(error));
    }
    let unlabelled = reply("200 OK", r#"{"id":"shp_1","postage_label":null}"#);
    assert_eq!(purchased(&[unlabelled]).await.0, Ok(None));
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    assert_eq!(purchased(&[cut]).await.0, Err(Error::Unreachable));
}

#[tokio::test]
async fn a_key_nobody_knows_is_not_bought_only_if_the_latest_shipments_say_so() {
    let unknown = || reply("404 Not Found", "{}");
    let page = |shipments: Value| {
        let body = json!({ "shipments": shipments, "has_more": true }).to_string();
        [unknown(), reply("200 OK", &body)]
    };
    let bought = json!({
        "id": "shp_2",
        "reference": KEY,
        "tracking_code": "9401",
        "postage_label": { "label_url": "u" },
    });
    let other =
        json!({ "id": "shp_1", "reference": "another", "postage_label": { "label_url": "o" } });
    let nameless = json!({ "id": "shp_0", "reference": null });

    let (label, requests) = purchased(&page(json!([nameless, other, bought]))).await;
    assert_eq!(label.unwrap().unwrap().shipment_id, "shp_2");
    assert_eq!(requests.len(), PURCHASED_REQUESTS as usize);
    let latest = requests[1].to_ascii_lowercase();
    assert!(latest.starts_with("get /v2/shipments?page_size=100 http/1.1\r\n"));
    assert!(latest.contains("\r\nauthorization: basic zml4dhvyzs1rzxk6\r\n"));

    let mut unlabelled = bought.clone();
    unlabelled["postage_label"] = json!(null);
    for shipments in [json!([]), json!([nameless, other]), json!([unlabelled])] {
        assert_eq!(purchased(&page(shipments)).await.0, Ok(None));
    }
    // A page may be larger than any one shipment.
    let mut large = other.clone();
    large["messages"] = json!(" ".repeat(LARGEST_REPLY));
    assert_eq!(purchased(&page(json!([large]))).await.0, Ok(None));

    let mut untracked = bought.clone();
    untracked["tracking_code"] = json!(null);
    for shipments in [json!(null), json!({}), json!([null]), json!([untracked])] {
        assert_eq!(purchased(&page(shipments)).await.0, Err(Error::Unreadable));
    }
    for (status, body, error) in [
        // What an address that is not EasyPost's says to everything.
        ("404 Not Found", "{}", Error::Refused(404)),
        ("401 Unauthorized", "{}", Error::Refused(401)),
        ("200 OK", "<html>", Error::Unreadable),
        ("200 OK", &" ".repeat(LARGEST_PAGE + 1), Error::Unreadable),
    ] {
        let replies = [unknown(), reply(status, body)];
        assert_eq!(purchased(&replies).await.0, Err(error));
    }
}

#[test]
fn a_shipment_without_a_whole_label_is_no_label_or_an_error() {
    let read = |shipment: Value| label(&shipment, Mode::Test);
    let least =
        json!({ "id": "shp_1", "tracking_code": "9400", "postage_label": { "label_url": "u" } });
    assert_eq!(
        read(least.clone()),
        Ok(Some(Label {
            mode: Mode::Test,
            shipment_id: "shp_1".to_owned(),
            label_id: "shp_1".to_owned(),
            carrier: "USPS".to_owned(),
            document_url: "u".to_owned(),
            tracking: "9400".to_owned(),
            amount_cents: None,
            currency: "USD".to_owned(),
        }))
    );
    let with = |field: &str, value: Value| {
        let mut shipment = least.clone();
        shipment[field] = value;
        read(shipment)
    };
    assert_eq!(with("postage_label", json!(null)), Ok(None));
    for (field, value) in [
        ("tracking_code", json!(null)),
        ("tracking_code", json!("")),
        ("id", json!(null)),
        ("id", json!(7)),
        ("mode", json!("other")),
        ("postage_label", json!({})),
        (
            "postage_label",
            json!({ "label_pdf_url": "", "label_url": "u" }),
        ),
    ] {
        assert_eq!(with(field, value), Err(Error::Unreadable), "{field}");
    }
}

#[test]
fn cents_round_as_the_incumbent_rounds() {
    for (amount, expected) in [
        (json!("5.29"), Some(529)),
        (json!("5.29000"), Some(529)),
        (json!("1.005"), Some(100)),
        (json!("8.285"), Some(829)),
        (json!(4), Some(400)),
        (json!("0"), Some(0)),
        (json!("abc"), None),
        (json!("-1"), None),
        (json!("1e3"), None),
        (json!(""), None),
        (json!(null), None),
    ] {
        assert_eq!(cents(&amount), expected, "{amount}");
    }
}

#[test]
fn a_key_goes_only_to_an_https_address_or_this_machine() {
    let base = |text| address(text);
    assert_eq!(base(LIVE).as_deref(), Some(LIVE));
    assert_eq!(
        base("https://a.test/v2/").as_deref(),
        Some("https://a.test/v2")
    );
    assert_eq!(base("https://a.test").as_deref(), Some("https://a.test"));
    for here in [
        "http://localhost:1/v2",
        "http://127.0.0.1:1",
        "http://[::1]:1/v2",
    ] {
        assert!(base(here).is_some(), "{here}");
    }
    for wrong in [
        "",
        "api.easypost.com/v2",
        "http://api.easypost.com/v2",
        "http://localhost.example.test/v2",
        "https://user@api.easypost.com/v2",
        "https://:word@api.easypost.com/v2",
        "https://api.easypost.com/v2?a=b",
        "https://api.easypost.com/v2#a",
        "file:///etc/hosts",
    ] {
        assert_eq!(base(wrong), None, "{wrong}");
    }
    for key in ["", "a key", "a:key", "key\n", "k\u{e9}y"] {
        assert!(EasyPost::new(key, None, Mode::Test).is_none(), "{key:?}");
    }
}

#[test]
fn an_id_names_one_shipment() {
    assert_eq!(
        segment("a/b?c#d e%").as_deref(),
        Some("a%2Fb%3Fc%23d%20e%25")
    );
    assert_eq!(segment("\u{e9}").as_deref(), Some("%C3%A9"));
    for other in ["", ".", ".."] {
        assert_eq!(segment(other), None);
    }
}

#[test]
fn the_incumbent_still_asks_this_way() {
    let incumbent = include_str!("../../index.ts");
    for kept in [
        &format!("options.apiBaseUrl ?? \"{LIVE}\""),
        "/shipments/${encodeURIComponent(request.idempotencyKey)}",
        &format!("(\"/shipments{LATEST}\", {{"),
        "find((candidate) => candidate.reference === request.idempotencyKey)",
        "if (typeof shipment?.id !== \"string\") {",
        "if (!shipment?.postage_label) {",
        "AbortSignal.timeout(15_000)",
        "/shipments/${encodeURIComponent(request.providerShipmentId)}",
        "${apiBaseUrl}${path}/refund",
        "if (response.status === 422) return { status: \"rejected\", refundReference: null };",
        "return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;",
        "label?.label_pdf_url ?? label?.label_url",
    ] {
        assert!(incumbent.contains(kept), "{kept}");
    }
}
