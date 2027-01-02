use super::{order::SERVICES, *};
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
        while !whole(&request) {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        // The client hangs up on a reply it refuses to read to its end.
        let _ = stream.write_all(reply.as_bytes()).await;
        let _ = stream.shutdown().await;
        requests.push(String::from_utf8(request).unwrap());
    }
    requests
}

/// Whether a request has come with all of the body it announces.
fn whole(request: &[u8]) -> bool {
    let text = String::from_utf8_lossy(request).to_ascii_lowercase();
    let Some((head, body)) = text.split_once("\r\n\r\n") else {
        return false;
    };
    let length = head.split("content-length: ").nth(1);
    let length = length.map_or(0, |rest| rest.lines().next().unwrap().parse().unwrap());
    body.len() >= length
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
async fn an_answer_that_is_not_clear_is_never_taken_for_no_refund() {
    let other = json!({ "id": "shp_2", "refund_status": null }).to_string();
    for (status, body) in [
        ("200 OK", r#"{"id":"shp_1","refund_status":"on_hold"}"#),
        ("200 OK", r#"{"id":"shp_1","refund_status":""}"#),
        ("200 OK", r#"{"id":"shp_1","refund_status":7}"#),
        ("200 OK", r#"{"refund_status":"refunded"}"#),
        ("200 OK", &*other),
        ("200 OK", "["),
        ("200 OK", "null"),
    ] {
        let unclear = reply(status, body);
        // The first look: nothing is asked for then.
        let (refund, requests) = refunded(std::slice::from_ref(&unclear)).await;
        assert_eq!(
            (refund, requests),
            (Err(Error::Unreadable), vec![READ.to_owned()]),
            "{body}"
        );
        let refused = [
            shipment(json!(null)),
            reply("422 Unprocessable Entity", "{}"),
            unclear.clone(),
        ];
        assert_eq!(refunded(&refused).await.0, Err(Error::Unreadable), "{body}");
        let accepted = [shipment(json!(null)), unclear];
        assert_eq!(
            refunded(&accepted).await.0,
            Err(Error::Unreadable),
            "{body}"
        );
    }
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
    let read = |shipment: Value| label(&shipment, &Value::Null, Mode::Test);
    let least =
        json!({ "id": "shp_1", "tracking_code": "9400", "postage_label": { "label_url": "u" } });
    assert_eq!(
        read(least.clone()),
        Ok(Some(Label {
            mode: Mode::Test,
            shipment_id: "shp_1".to_owned(),
            label_id: "shp_1".to_owned(),
            rate_id: None,
            carrier: "USPS".to_owned(),
            service: "USPS".to_owned(),
            document_url: "u".to_owned(),
            tracking: "9400".to_owned(),
            tracking_url: None,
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

fn order() -> Value {
    let party = |name: &str| {
        json!({
            "name": format!(" {name} "),
            "company": "  ",
            "street1": "1 Main St",
            "city": "Reno",
            "state": "NV",
            "postalCode": "89501",
            "country": "",
            "phone": null,
            "email": "a@b.test ",
        })
    };
    json!({
        "recipient": party("Buyer"),
        "sender": party("Seller"),
        "package": { "lengthInches": 6, "widthInches": 4.25, "heightInches": 1, "weightOunces": 3 },
        "serviceLevel": " GroundAdvantage ",
    })
}

fn rated() -> Value {
    json!({
        "id": "shp_1",
        "mode": "test",
        "rates": [
            { "id": "rate_ups", "carrier": "UPS", "service": "GroundAdvantage", "rate": "1.00", "currency": "USD" },
            { "id": "rate_first", "carrier": "USPS", "service": "First", "rate": "2.00", "currency": "USD" },
            { "id": "rate_1", "carrier": "usps", "service": "groundadvantage", "rate": "5.29", "currency": "USD" },
        ],
    })
}

/// A bought shipment whose reply does not repeat the rate.
fn bought() -> Value {
    json!({
        "id": "shp_1",
        "tracking_code": "9400",
        "postage_label": { "id": "pl_1", "label_pdf_url": "https://a.test/1.pdf" },
        "tracker": { "public_url": "https://track.easypost.com/abc" },
    })
}

/// What a purchase came to, and each request's first line and body.
async fn buys(
    request: &Value,
    replies: Vec<String>,
) -> (Result<Label, Unsold>, Vec<(String, Value)>) {
    let (easypost, listener) = stand_in().await;
    let order = Order::read("shipment:shp:purchase:1", request).unwrap();
    let (label, requests) = tokio::join!(easypost.purchase(&order), answer(listener, replies));
    let read = |request: String| {
        let (head, body) = request.split_once("\r\n\r\n").unwrap();
        let line = head.lines().next().unwrap().to_owned();
        (line, serde_json::from_str(body).unwrap())
    };
    (label, requests.into_iter().map(read).collect())
}

fn ok(body: &Value) -> String {
    reply("200 OK", &body.to_string())
}

const RATE: &str = "POST /v2/shipments HTTP/1.1";
const BUY: &str = "POST /v2/shipments/shp_1/buy HTTP/1.1";

#[tokio::test]
async fn a_label_is_bought_at_the_rate_of_the_service_asked_for() {
    let (label, requests) = buys(&order(), vec![ok(&rated()), ok(&bought())]).await;
    assert_eq!(
        label,
        Ok(Label {
            mode: Mode::Test,
            shipment_id: "shp_1".to_owned(),
            label_id: "pl_1".to_owned(),
            rate_id: Some("rate_1".to_owned()),
            carrier: "usps".to_owned(),
            service: "groundadvantage".to_owned(),
            document_url: "https://a.test/1.pdf".to_owned(),
            tracking: "9400".to_owned(),
            tracking_url: Some("https://track.easypost.com/abc".to_owned()),
            amount_cents: Some(529),
            currency: "USD".to_owned(),
        })
    );
    let party = |name: &str| {
        json!({
            "name": name, "company": null, "street1": "1 Main St", "street2": null, "city": "Reno",
            "state": "NV", "zip": "89501", "country": "US", "phone": null, "email": "a@b.test",
        })
    };
    let shipment = json!({
        "reference": "shipment:shp:purchase:1",
        "to_address": party("Buyer"),
        "from_address": party("Seller"),
        "parcel": { "length": 6, "width": 4.25, "height": 1, "weight": 3 },
        "options": { "label_format": "PDF" },
    });
    let asked = [
        (RATE.to_owned(), json!({ "shipment": shipment })),
        (BUY.to_owned(), json!({ "rate": { "id": "rate_1" } })),
    ];
    assert_eq!(requests, asked);
}

#[tokio::test]
async fn a_purchase_passes_on_its_options_and_checks_its_insurance() {
    let mut request = order();
    request["labelSize"] = "4x6".into();
    request["deliveryConfirmation"] = "signature".into();
    request["insuranceAmount"] = "100".into();
    request["package"]["mailpieceClass"] = "letter".into();
    let mut insured = bought();
    insured["insurance"] = "100.00000".into();
    let (label, requests) = buys(&request, vec![ok(&rated()), ok(&insured)]).await;
    assert!(label.is_ok());
    let shipment = &requests[0].1["shipment"];
    assert_eq!(
        shipment["options"],
        json!({ "label_format": "PDF", "label_size": "4x6", "delivery_confirmation": "SIGNATURE" })
    );
    assert_eq!(shipment["parcel"]["predefined_package"], "Letter");
    assert_eq!(
        requests[1].1,
        json!({ "rate": { "id": "rate_1" }, "insurance": "100" })
    );
    // A later look for the label takes the same insurance for an answer.
    for (shipment, asked) in [
        (&insured, Some("100")),
        (&bought(), Some("")),
        (&bought(), Some("0.00")),
        (&bought(), None),
    ] {
        let found = recovers(asked, vec![ok(shipment)]).await;
        assert!(matches!(found, Ok(Found::Label(_))), "{asked:?}");
    }
}

/// What a look for an earlier purchase came to.
async fn recovers(insurance: Option<&str>, replies: Vec<String>) -> Result<Found, Error> {
    let (easypost, listener) = stand_in().await;
    let look = easypost.recovered(KEY, insurance);
    tokio::join!(look, answer(listener, replies)).0
}

#[tokio::test]
async fn a_label_without_its_insurance_is_named_so_that_it_can_be_given_back() {
    let mut request = order();
    request["insuranceAmount"] = "100".into();
    let with = |changes: Value| {
        let mut shipment = bought();
        for (field, value) in changes.as_object().unwrap() {
            shipment[field] = value.clone();
        }
        shipment
    };
    let named = |label: &str, tracking: Option<&str>| Bought {
        shipment_id: "shp_1".to_owned(),
        label_id: label.to_owned(),
        tracking: tracking.map(str::to_owned),
    };
    for (shipment, label) in [
        (bought(), named("pl_1", Some("9400"))),
        (
            with(json!({ "insurance": "99.00" })),
            named("pl_1", Some("9400")),
        ),
        // Nobody uses it, so what a label lacks for use is no reason to keep it.
        (
            with(json!({ "postage_label": { "id": "pl_1" }, "tracking_code": null })),
            named("pl_1", None),
        ),
        (
            with(json!({ "postage_label": {}, "tracking_code": "" })),
            named("shp_1", None),
        ),
    ] {
        let (sold, requests) = buys(&request, vec![ok(&rated()), ok(&shipment)]).await;
        assert_eq!(
            (sold, requests.len()),
            (Err(Unsold::Uninsured(label.clone())), 2)
        );
        let found = recovers(Some("100"), vec![ok(&shipment)]).await;
        assert_eq!(found, Ok(Found::Uninsured(label.clone())));
        let mut listed = shipment.clone();
        listed["reference"] = KEY.into();
        let page = ok(&json!({ "shipments": [listed] }));
        let found = recovers(Some("100"), vec![reply("404 Not Found", "{}"), page]).await;
        assert_eq!(found, Ok(Found::Uninsured(label)));
    }
    // One that EasyPost does not name cannot be given back, and is still to be found.
    let nameless = with(json!({ "id": null }));
    let (sold, _) = buys(&request, vec![ok(&rated()), ok(&nameless)]).await;
    assert_eq!(sold, Err(Unsold::Unknown(Error::Unreadable)));
    let found = recovers(Some("100"), vec![ok(&nameless)]).await;
    assert_eq!(found, Err(Error::Unreadable));
    // A shipment that no label was bought for has no insurance either.
    let unlabelled = with(json!({ "postage_label": null }));
    let found = recovers(Some("100"), vec![ok(&unlabelled)]).await;
    assert_eq!(found, Ok(Found::Nothing));
}

#[tokio::test]
async fn a_purchase_asks_once_and_says_when_nothing_was_bought() {
    let nothing = |error, name, message: &str| {
        let message = message.to_owned();
        Err(Unsold::Nothing(Refusal {
            error,
            name,
            message,
        }))
    };
    let mut other = order();
    other["serviceLevel"] = " Priority".into();
    let mut foreign = rated();
    foreign["rates"].as_array_mut().unwrap().truncate(1);
    for (rated, words) in [
        (
            rated(),
            "USPS service level  Priority is not available for this shipment.",
        ),
        (foreign, "No USPS rates were returned for this shipment."),
        (
            json!({ "id": "shp_1" }),
            "No USPS rates were returned for this shipment.",
        ),
    ] {
        let (label, requests) = buys(&other, vec![ok(&rated)]).await;
        let none = nothing(Error::NoRate, Refusal::CAPABILITY, words);
        assert_eq!((label, requests.len()), (none, 1));
    }

    let of_mode = |mode: Value| {
        let mut rated = rated();
        rated["mode"] = mode;
        ok(&rated)
    };
    let (label, requests) = buys(&order(), vec![of_mode("production".into())]).await;
    let other_mode = nothing(Error::OtherMode, Refusal::VALIDATION, OTHER_MODE);
    assert_eq!((label, requests.len()), (other_mode, 1));
    for unnamed in [Value::Null, "".into(), "sandbox".into()] {
        let (label, requests) = buys(&order(), vec![of_mode(unnamed), ok(&bought())]).await;
        assert_eq!((label.is_ok(), requests.len()), (true, 2));
    }

    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    let unanswered = "EasyPost did not answer. Nothing was bought.";
    let refused = |status| reply(status, r#"{"error":{"message":"1 Main St"}}"#);
    let mut nameless = rated();
    nameless["id"] = Value::Null;
    for (first, error, words) in [
        (
            refused("422 Unprocessable Entity"),
            Error::Refused(422),
            "1 Main St",
        ),
        (
            reply("401 Unauthorized", "<html>"),
            Error::Refused(401),
            "EasyPost request failed.",
        ),
        (cut.clone(), Error::Unreachable, unanswered),
        (reply("200 OK", "<html>"), Error::Unreadable, unanswered),
        (ok(&nameless), Error::Unreadable, unanswered),
    ] {
        let (label, requests) = buys(&order(), vec![first]).await;
        // What EasyPost wrote is for the seller and never for a log.
        assert!(!format!("{label:?}").contains("Main"));
        let nothing = nothing(error, Refusal::PROVIDER, words);
        assert_eq!((label, requests.len()), (nothing, 1));
    }

    let mut unlabelled = bought();
    unlabelled["postage_label"] = Value::Null;
    for (last, error) in [
        (refused("500 Internal Server Error"), Error::Refused(500)),
        (ok(&unlabelled), Error::Unreadable),
        (reply("200 OK", "<html>"), Error::Unreadable),
        (cut, Error::Unreachable),
    ] {
        let (label, requests) = buys(&order(), vec![ok(&rated()), last]).await;
        assert_eq!((label, requests.len()), (Err(Unsold::Unknown(error)), 2));
    }
}

#[test]
fn a_refusal_is_told_in_easyposts_words() {
    for (reply, said) in [
        (json!({ "error": { "message": "No." } }), "No."),
        (json!({ "error": { "message": null } }), "null"),
        (json!({ "error": { "message": ["a", null, 2] } }), "a,,2"),
        (json!({ "error": { "code": "X" } }), "[object Object]"),
        (json!({ "error": "No." }), "No."),
        (json!({}), "EasyPost request failed."),
        (json!([]), "EasyPost request failed."),
    ] {
        assert_eq!(words(Some(&reply)), said);
    }
    assert_eq!(words(None), "EasyPost request failed.");
}

#[test]
fn an_order_the_incumbent_refuses_is_not_read() {
    assert!(Order::read("a", &order()).is_some());
    assert!(Order::read("", &order()).is_none());
    for (at, value) in [
        ("/recipient/name", json!("  ")),
        ("/recipient/street1", json!(null)),
        ("/sender/postalCode", json!(89501)),
        ("/sender/country", json!("  ")),
        ("/sender/phone", json!(7)),
        ("/package/weightOunces", json!(0)),
        ("/package/lengthInches", json!("6")),
        ("/package", json!(null)),
        ("/serviceLevel", json!("")),
    ] {
        let mut request = order();
        *request.pointer_mut(at).unwrap() = value;
        assert!(Order::read("a", &request).is_none(), "{at}");
    }
}

#[test]
fn a_service_is_asked_for_by_easyposts_name() {
    for (asked, name) in [
        ("USPS_GROUND_ADVANTAGE", "groundadvantage"),
        (" usps_priority ", "priority"),
        ("PRIORITY_EXPRESS", "express"),
        ("GroundAdvantage", "groundadvantage"),
        ("LibraryMail", "librarymail"),
    ] {
        let mut request = order();
        request["serviceLevel"] = asked.into();
        assert_eq!(Order::read("key", &request).unwrap().service, name);
    }
    let incumbent = include_str!("../../index.ts");
    let table = incumbent.split("const uspsServices").nth(1).unwrap();
    let table = table
        .split_once("= {")
        .unwrap()
        .1
        .split_once("};")
        .unwrap()
        .0;
    let names = table.lines().filter_map(|line| {
        let (asked, name) = line.trim().split_once(": ")?;
        Some((asked, name.trim_end_matches(',').trim_matches('"')))
    });
    assert_eq!(names.collect::<Vec<_>>(), SERVICES);
}

#[test]
fn insurance_is_the_same_amount() {
    for (asked, covered, same) in [
        ("100", Some("100.00"), true),
        ("100.5", Some("100.50000"), true),
        ("100.50", Some("100.50"), true),
        ("100", Some("100"), true),
        ("100", Some("100.0"), true),
        (" 0100.00 ", Some("\u{feff}100"), true),
        ("100", Some("100.001"), false),
        ("100", Some("99.00"), false),
        ("100", Some("0.00"), false),
        ("100", Some(""), false),
        ("100", None, false),
        // As floating point these two are the same number.
        ("90071992547409.91", Some("90071992547409.92"), false),
        ("1e2", Some("100.00"), false),
        ("100.", Some("100.00"), false),
        (".50", Some("0.50"), false),
        ("-1", Some("-1"), false),
        (" ", None, false),
        ("much", None, false),
        ("", None, true),
        ("", Some("0.00"), true),
        ("0", None, true),
        ("0.00", None, true),
        ("0.00", Some("5.00"), true),
    ] {
        assert_eq!(order::covers(asked, covered), same, "{asked} {covered:?}");
    }
}

#[test]
fn only_easyposts_own_tracking_page_is_kept() {
    let url = |url: &str| tracking_url(&json!({ "tracker": { "public_url": url } }));
    let own = "https://track.easypost.com/abc";
    assert_eq!(url(own).as_deref(), Some(own));
    for other in [
        "",
        "http://track.easypost.com/abc",
        "https://track.easypost.com.test/abc",
        "https://track.easypost.com:444/abc",
        "https://user@track.easypost.com/abc",
    ] {
        assert_eq!(url(other), None, "{other}");
    }
    assert_eq!(tracking_url(&json!({ "tracker": null })), None);
}

#[tokio::test]
async fn a_void_is_asked_for_without_reading_first() {
    let answer = json!({ "id": "shp_1", "mode": "production", "refund_status": "not_applicable" });
    let told = voided(Mode::Production, Some("shp_1"), RefundStatus::Rejected);
    assert_eq!(void(&[ok(&answer)]).await, (Ok(told), vec![ASK.to_owned()]));
    let silent = voided(Mode::Test, Some("shp_1"), RefundStatus::Submitted);
    assert_eq!(void(&[shipment(json!(null))]).await.0, Ok(silent));
}

fn voided(mode: Mode, reference: Option<&str>, status: RefundStatus) -> Voided {
    let reference = reference.map(str::to_owned);
    let refund = Refund { status, reference };
    Voided { mode, refund }
}

async fn void(replies: &[String]) -> (Result<Voided, Unclear>, Vec<String>) {
    let (easypost, listener) = stand_in().await;
    let (voided, requests) =
        tokio::join!(easypost.void("shp_1"), answer(listener, replies.to_vec()));
    let first = |request: &String| request.lines().next().unwrap().to_owned();
    (voided, requests.iter().map(first).collect())
}

#[tokio::test]
async fn a_void_that_is_turned_down_is_checked_against_what_stands() {
    let refused = || reply("422 Unprocessable Entity", "{}");
    let both = || vec![ASK.to_owned(), READ.to_owned()];
    let rejected = voided(Mode::Test, None, RefundStatus::Rejected);
    let asked = void(&[refused(), shipment(json!(null))]).await;
    assert_eq!(asked, (Ok(rejected), both()));
    // An earlier request for it stands, whatever the refusal was.
    for turned_down in [refused(), reply("500 Internal Server Error", "")] {
        let standing = voided(Mode::Test, Some("shp_1"), RefundStatus::Submitted);
        let asked = void(&[turned_down, shipment(json!("submitted"))]).await;
        assert_eq!(asked, (Ok(standing), both()));
    }
}

#[tokio::test]
async fn a_void_nobody_can_tell_the_end_of_keeps_the_status_and_the_code_only() {
    let refusal = |code: Value| {
        let error = json!({ "error": { "code": code, "message": "2 Market St" } });
        reply("503 Service Unavailable", &error.to_string())
    };
    let unclear = |error, status, code: Option<&str>| {
        let code = code.map(str::to_owned);
        Err(Unclear {
            error,
            status,
            code,
        })
    };
    let none = || shipment(json!(null));
    let long = "A".repeat(81);
    for (code, kept) in [
        (
            json!("SHIPMENT.REFUND.UNAVAILABLE"),
            Some("SHIPMENT.REFUND.UNAVAILABLE"),
        ),
        (json!("2 Market St"), None),
        (json!(""), None),
        (json!(long), None),
        (json!(7), Some("7")),
    ] {
        let expected = unclear(Error::Refused(503), Some(503), kept);
        assert_eq!(void(&[refusal(code), none()]).await.0, expected);
    }
    // What the look was told counts, not the refusal before it.
    let refused = || reply("422 Unprocessable Entity", "{}");
    let unread = || unclear(Error::Unreadable, Some(200), None);
    let gone = reply("404 Not Found", r#"{"error":{"code":"NOT_FOUND"}}"#);
    let expected = unclear(Error::Refused(404), Some(404), Some("NOT_FOUND"));
    assert_eq!(void(&[refused(), gone]).await.0, expected);
    assert_eq!(void(&[refused(), ok(&json!({}))]).await.0, unread());
    for body in [
        "[]",
        "[",
        "{}",
        r#"{"id":"shp_1","refund_status":"on_hold"}"#,
    ] {
        assert_eq!(void(&[reply("200 OK", body)]).await.0, unread(), "{body}");
    }
    let (easypost, listener) = stand_in().await;
    drop(listener);
    let expected = unclear(Error::Unreachable, None, None);
    assert_eq!(easypost.void("shp_1").await, expected);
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
    let base = |text| base_address(text);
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

#[tokio::test]
async fn a_label_on_a_named_shipment_is_told_with_its_refund_and_insurance() {
    let look = async |insurance: Option<&str>, reply: String| {
        let (easypost, listener) = stand_in().await;
        let (found, asked) = tokio::join!(
            easypost.sold("shp_1", insurance),
            answer(listener, vec![reply])
        );
        assert!(
            asked[0].starts_with("GET /v2/shipments/shp_1 "),
            "{}",
            asked[0]
        );
        assert_eq!(asked.len(), 1);
        found
    };
    let letter = json!({ "id": "shp_1", "mode": "test", "postage_label": {} });
    let least = Sold {
        mode: Mode::Test,
        shipment_id: "shp_1".to_owned(),
        label_id: "shp_1".to_owned(),
        carrier: "USPS".to_owned(),
        service: "USPS".to_owned(),
        document_url: None,
        tracking: None,
        tracking_url: None,
        amount_cents: None,
        currency: None,
        refund: None,
        insured: true,
    };
    assert_eq!(look(None, ok(&letter)).await, Ok(Some(least.clone())));
    assert_eq!(
        look(Some("50.00"), ok(&letter)).await,
        Ok(Some(Sold {
            insured: false,
            ..least
        }))
    );
    let mut parcel = bought();
    parcel["insurance"] = json!("250.00");
    parcel["refund_status"] = json!("not_applicable");
    let found = look(Some("250"), ok(&parcel)).await.unwrap().unwrap();
    assert_eq!(
        (found.insured, found.refund),
        (true, Some(RefundStatus::Rejected))
    );
    for (body, expected) in [
        (json!({ "id": "shp_1", "postage_label": null }), Ok(None)),
        (
            json!({ "id": 1, "postage_label": {} }),
            Err(Error::Unreadable),
        ),
        (json!({ "postage_label": {} }), Err(Error::Unreadable)),
        (json!([]), Err(Error::Unreadable)),
    ] {
        assert_eq!(look(None, ok(&body)).await, expected, "{body}");
    }
    let missing = reply("404 Not Found", "{}");
    assert_eq!(look(None, missing).await, Err(Error::Refused(404)));
}

#[test]
fn a_whole_price_is_exact_postage_and_what_insurance_costs() {
    for (rate, insured, cents) in [
        (json!("4.5"), None, Some(450)),
        (json!(4.05), None, Some(405)),
        (json!(" 12 "), Some("0.00"), Some(1200)),
        // A dollar at least, and a dollar for each hundred begun.
        (json!("4.50"), Some("10.00"), Some(550)),
        (json!("4.50"), Some("100.01"), Some(551)),
        (json!("4.50"), Some("250.00"), Some(700)),
        (json!("4.50"), Some("none"), Some(450)),
        (json!("4.505"), None, None),
        (json!("4."), None, None),
        (json!(".5"), None, None),
        (json!("-4.50"), None, None),
        (json!("1e2"), None, None),
        (json!("99999999999999999"), None, None),
        (json!(null), None, None),
        (json!(true), None, None),
    ] {
        assert_eq!(
            whole_price(Some(&rate), insured),
            cents,
            "{rate} {insured:?}"
        );
    }
    assert_eq!(whole_price(None, None), None);
}

#[test]
fn the_incumbent_still_asks_this_way() {
    let incumbent = include_str!("../../index.ts");
    for kept in [
        &format!("options.apiBaseUrl ?? \"{LIVE}\""),
        "/shipments/${encodeURIComponent(request.idempotencyKey)}",
        &format!("(\"{LATEST}\", {{"),
        "find((candidate) => candidate.reference === request.idempotencyKey)",
        "if (typeof shipment?.id !== \"string\") {",
        "if (!shipment?.postage_label) {",
        "AbortSignal.timeout(15_000)",
        "const rated = await createRatedShipment(request, AbortSignal.timeout(15_000));\n        // ",
        "if (asPostageProviderMode(rated.shipment.mode)) requireOwnMode(rated.shipment);\n        return rated;",
        "return value === \"production\" || value === \"test\" ? value : null;",
        &format!("message: \"{OTHER_MODE}\","),
        "const { shipment, selectedRate } = await beforeBuying(async () => {",
        "message: explained?.message ?? \"EasyPost did not answer. Nothing was bought.\",",
        "return String((error as { message?: unknown }).message);",
        "return \"EasyPost request failed.\";",
        "? \"No USPS rates were returned for this shipment.\"",
        ": `USPS service level ${request.serviceLevel} is not available for this shipment.`,",
        "validateProviderInsurance(request.insuranceAmount, purchased, providerMode);",
        "validateProviderInsurance(request.insuranceAmount, shipment, providerMode);",
        "providerShipmentId: shipment.id,",
        "providerLabelId: shipment.postage_label?.id ?? shipment.id,",
        "trackingIdentifier: shipment.tracking_code || null,",
        "/shipments/${encodeURIComponent(request.providerShipmentId)}",
        "refundFetch(`${shipmentPath(providerShipmentId)}/refund`, \"POST\")",
        "refundFetch(shipmentPath(providerShipmentId), \"GET\")",
        "if (shipment?.id !== providerShipmentId || (!refund && (shipment.refund_status ?? null) !== null)) {",
        "standing ?? (response.status === 422 ? { status: \"rejected\", refundReference: null } : null);",
        "return code !== null && /^[\\w.]{1,80}$/.test(code) ? code : null;",
        "return Number.isFinite(parsed) ? Math.round(parsed * 100) : null;",
        "label?.label_pdf_url ?? label?.label_url",
        "easyPostRequest<EasyPostShipment>(\"/shipments\", {",
        "`/shipments/${shipment.id}/buy`",
        "const { refund, shipment } = await requestRefund(request.providerShipmentId);",
        "country: normalizeText(address.country || \"US\", \"Country\"),",
        "...(request.labelSize ? { label_size: request.labelSize } : {}),",
        "...(request.deliveryConfirmation === \"signature\" ? { delivery_confirmation: \"SIGNATURE\" } : {}),",
        "...(request.insuranceAmount ? { insurance: request.insuranceAmount } : {}),",
        "providerRateId: shipment.selected_rate?.id ?? fallbackRate?.id ?? null,",
        "refundReference: refund ? refund.refundReference : request.providerShipmentId,",
        "refundStatus: refund?.status ?? \"submitted\",",
        "const match = /^(\\d+)(?:\\.(\\d{1,2})0*)?$/.exec(value.trim());",
        "const asked = insuredCents(requestedAmount || \"0\");",
        "return asked === 0n || (asked !== null && asked === insuredCents(shipment.insurance));",
        "{ method: \"GET\", signal: recoveryTimeout() },\n      );\n      if (!shipment.postage_label) return null;",
        "labelDocumentUrl: label?.label_pdf_url ?? label?.label_url ?? null,",
        "postageAmountCents: labelCents(shipment.selected_rate?.rate, shipment.insurance),",
        "postageCurrency: shipment.selected_rate?.currency ?? null,",
        "const match = /^(\\d+)(?:\\.(\\d{1,2}))?$/.exec(String(value).trim());",
        "return insured ? Math.max(100, Math.ceil(insured / 100)) : 0;",
        "return postage === null ? null : postage + insuranceCents(insuredAmount);",
        "if (shipment.mode !== providerMode) {",
        "requireOwnMode(shipment);\n      if (shipment.postage_label) return boughtAsAsked(shipment);\n      requireSellable();",
        "cents === null || cents > request.maxPostage.amountCents) {",
        "if (response.ok && body?.postage_label) return boughtAsAsked(body);",
        "if (easyPostErrorCode(body) === \"SHIPMENT.POSTAGE.EXISTS\") {",
    ] {
        assert!(incumbent.contains(kept), "{kept}");
    }
}

/// What a quote came to, and the one request it is.
async fn quoted(request: &Value, shipment: &Value) -> (Result<(i64, String), Missed>, Value) {
    let (easypost, listener) = stand_in().await;
    let order = Order::quoted(request).unwrap();
    let (quote, requests) =
        tokio::join!(easypost.quote(&order), answer(listener, vec![ok(shipment)]));
    let [request] = &requests[..] else {
        panic!("{} requests", requests.len());
    };
    let (head, body) = request.split_once("\r\n\r\n").unwrap();
    assert_eq!(head.lines().next(), Some(RATE));
    (quote, serde_json::from_str(body).unwrap())
}

#[tokio::test]
async fn a_quote_is_a_shipment_without_a_name_that_nobody_buys() {
    let (quote, asked) = quoted(&order(), &rated()).await;
    assert_eq!(quote, Ok((529, "USD".to_owned())));
    assert!(asked["shipment"].get("reference").is_none());
    let bought = Order::read("a", &order()).unwrap();
    let mut bought = bought.shipment;
    bought.as_object_mut().unwrap().remove("reference");
    assert_eq!(asked["shipment"], bought);

    let mut insured = order();
    insured["insuranceAmount"] = "250.00".into();
    assert_eq!(
        quoted(&insured, &rated()).await.0,
        Ok((779, "USD".to_owned()))
    );

    // It needs no ids, and another mode or none is no price of this account.
    let mut nameless = rated();
    nameless["id"] = Value::Null;
    assert!(quoted(&order(), &nameless).await.0.is_ok());
    let unread = || Missed::Unknown(Error::Unreadable);
    for (at, value, missed) in [
        (
            "/mode",
            json!("production"),
            Missed::Declined(Declined::Mode),
        ),
        ("/mode", Value::Null, Missed::Declined(Declined::Mode)),
        ("/rates/2/rate", json!("5.291"), unread()),
        ("/rates/2/rate", Value::Null, unread()),
        (
            "/rates/2/service",
            json!("Express"),
            Missed::Declined(Declined::Service),
        ),
    ] {
        let mut shipment = rated();
        *shipment.pointer_mut(at).unwrap() = value;
        assert_eq!(quoted(&order(), &shipment).await.0, Err(missed), "{at}");
    }
}

mod reviewed {
    use super::*;

    const READ: &str = "GET /v2/shipments/shp_1 HTTP/1.1";

    fn asked(insurance: Option<&str>) -> Reviewed<'_> {
        Reviewed {
            shipment: "shp_1",
            service: "GroundAdvantage",
            insurance,
            cents: 529,
            currency: "USD",
            is_sold: true,
        }
    }

    fn sold_as(insurance: Value) -> Value {
        let mut shipment = bought();
        shipment["mode"] = "test".into();
        shipment["insurance"] = insurance;
        shipment["selected_rate"] = json!({ "carrier": "USPS", "service": "GroundAdvantage", "rate": "5.29", "currency": "USD" });
        shipment
    }

    /// What a purchase came to, and each request's first line.
    async fn buys(
        reviewed: Reviewed<'_>,
        replies: Vec<String>,
    ) -> (Result<Sold, Missed>, Vec<String>) {
        let (easypost, listener) = stand_in().await;
        let (sold, requests) =
            tokio::join!(easypost.buy_reviewed(&reviewed), answer(listener, replies));
        let line = |request: String| request.lines().next().unwrap().to_owned();
        (sold, requests.into_iter().map(line).collect())
    }

    #[tokio::test]
    async fn one_shipment_is_bought_at_the_reviewed_price() {
        let replies = vec![ok(&rated()), ok(&sold_as(Value::Null))];
        let (sold, requests) = buys(asked(None), replies).await;
        let sold = sold.unwrap();
        assert_eq!(
            (sold.label_id.as_str(), sold.amount_cents),
            ("pl_1", Some(529))
        );
        assert!(sold.insured);
        assert_eq!(requests, [READ, BUY]);
    }

    #[tokio::test]
    async fn nothing_is_asked_for_that_was_not_reviewed() {
        for (at, value, why) in [
            ("/mode", json!("production"), Declined::Mode),
            ("/mode", Value::Null, Declined::Mode),
            ("/rates/2/rate", json!("5.30"), Declined::Price),
            ("/rates/2/rate", json!("5.291"), Declined::Price),
            ("/rates/2/currency", json!("CAD"), Declined::Price),
            ("/rates/2/service", json!("Express"), Declined::Service),
        ] {
            let mut shipment = rated();
            *shipment.pointer_mut(at).unwrap() = value;
            let (sold, requests) = buys(asked(None), vec![ok(&shipment)]).await;
            assert_eq!(sold, Err(Missed::Declined(why)), "{at}");
            assert_eq!(requests, [READ]);
        }
        // Where no such label is sold, only one the shipment has already is the answer.
        let unsold = Reviewed {
            is_sold: false,
            ..asked(None)
        };
        let (sold, requests) = buys(unsold, vec![ok(&rated())]).await;
        assert_eq!(sold, Err(Missed::Declined(Declined::Mode)));
        assert_eq!(requests, [READ]);
        let (sold, _) = buys(unsold, vec![ok(&sold_as(Value::Null))]).await;
        assert!(sold.is_ok());
        // What insurance costs is part of the price.
        let (sold, requests) = buys(asked(Some("250.00")), vec![ok(&rated())]).await;
        assert_eq!(sold, Err(Missed::Declined(Declined::Price)));
        assert_eq!(requests, [READ]);
    }

    #[tokio::test]
    async fn a_shipment_bought_before_has_its_label_and_is_not_bought_again() {
        let (sold, requests) = buys(asked(None), vec![ok(&sold_as(Value::Null))]).await;
        assert_eq!(sold.unwrap().label_id, "pl_1");
        assert_eq!(requests, [READ]);

        let exists = reply(
            "422 Unprocessable Entity",
            r#"{"error":{"code":"SHIPMENT.POSTAGE.EXISTS","message":"It is."}}"#,
        );
        let replies = vec![ok(&rated()), exists.clone(), ok(&sold_as(Value::Null))];
        let (sold, requests) = buys(asked(None), replies).await;
        assert_eq!(sold.unwrap().label_id, "pl_1");
        assert_eq!(requests, [READ, BUY, READ]);

        let (sold, _) = buys(asked(None), vec![ok(&rated()), exists, ok(&rated())]).await;
        assert_eq!(sold, Err(Missed::Unknown(Error::Refused(422))));
    }

    #[tokio::test]
    async fn an_answer_that_is_not_certain_is_unknown() {
        let mut other = sold_as(Value::Null);
        other["id"] = "shp_2".into();
        for (replies, error) in [
            (vec![reply("500 Oops", "{}")], Error::Refused(500)),
            (vec![ok(&json!([]))], Error::Unreadable),
            (vec![ok(&rated()), ok(&rated())], Error::Unreadable),
            (vec![ok(&rated()), ok(&other)], Error::Unreadable),
            (
                vec![ok(&rated()), reply("402 No", "{}")],
                Error::Refused(402),
            ),
            (
                vec![ok(&rated()), reply("504 No", "gone")],
                Error::Unreadable,
            ),
        ] {
            let (sold, _) = buys(asked(None), replies).await;
            assert_eq!(sold, Err(Missed::Unknown(error)));
        }
    }

    #[tokio::test]
    async fn a_label_without_its_insurance_is_named() {
        let reviewed = Reviewed {
            cents: 779,
            ..asked(Some("250.00"))
        };
        let insured = ok(&sold_as(json!("250.0")));
        let (sold, _) = buys(reviewed, vec![ok(&rated()), insured]).await;
        assert_eq!(sold.unwrap().amount_cents, Some(779));
        for insurance in [Value::Null, json!("50.00")] {
            let (sold, _) = buys(reviewed, vec![ok(&rated()), ok(&sold_as(insurance))]).await;
            let bought = Bought {
                shipment_id: "shp_1".into(),
                label_id: "pl_1".into(),
                tracking: Some("9400".into()),
            };
            assert_eq!(sold, Err(Missed::Uninsured(bought)));
        }
    }

    #[tokio::test]
    async fn a_shipment_is_made_without_buying() {
        let made = async |shipment: Value| {
            let (easypost, listener) = stand_in().await;
            let order = Order::read("cs_ful_1", &order()).unwrap();
            let (made, requests) = tokio::join!(
                easypost.create(&order),
                answer(listener, vec![ok(&shipment)])
            );
            assert!(requests[0].starts_with(RATE));
            assert!(requests[0].contains(r#""reference":"cs_ful_1""#));
            made
        };
        assert_eq!(made(rated()).await, Ok("shp_1".to_owned()));
        for (at, value, why) in [
            (
                "/mode",
                json!("production"),
                Missed::Declined(Declined::Mode),
            ),
            ("/rates", json!([]), Missed::Declined(Declined::Service)),
            ("/id", Value::Null, Missed::Unknown(Error::Unreadable)),
        ] {
            let mut shipment = rated();
            *shipment.pointer_mut(at).unwrap() = value;
            assert_eq!(made(shipment).await, Err(why), "{at}");
        }
    }
}

const DOCUMENT: &str = "https://easypost-files.s3.amazonaws.com/files/a.pdf?signed=1";

async fn document(replied: &[u8]) -> (Result<Vec<u8>, Error>, Vec<String>) {
    let (easypost, listener) = stand_in().await;
    let read = async {
        let document = easypost.document(DOCUMENT).await?;
        document.read().await
    };
    let answered = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        while !whole(&request) {
            assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        }
        let _ = stream.write_all(replied).await;
        let _ = stream.shutdown().await;
        let request = String::from_utf8(request).unwrap();
        request.lines().map(str::to_owned).collect()
    };
    tokio::join!(read, answered)
}

#[tokio::test]
async fn a_document_is_read_whole_and_without_the_key() {
    let (read, request) = document(reply("200 OK", "%PDF-1.4").as_bytes()).await;
    assert_eq!(read.unwrap(), b"%PDF-1.4");
    assert_eq!(request[0], "GET /files/a.pdf HTTP/1.1");
    let is_key = |line: &String| line.to_ascii_lowercase().starts_with("authorization");
    assert!(!request.iter().any(is_key));
    // Its sender need not say how long it is.
    let unsaid = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n%PDF";
    assert_eq!(document(unsaid).await.0.unwrap(), b"%PDF");
}

#[tokio::test]
async fn a_document_that_is_cut_moved_missing_or_too_long_is_none() {
    let cut = b"HTTP/1.1 200 OK\r\nContent-Length: 9\r\nConnection: close\r\n\r\n%PDF";
    assert_eq!(document(cut).await.0, Err(Error::Unreachable));
    let moved =
        b"HTTP/1.1 302 Found\r\nLocation: https://169.254.169.254/\r\nContent-Length: 0\r\n\r\n";
    assert_eq!(document(moved).await.0, Err(Error::Refused(302)));
    let missing = reply("404 Not Found", "");
    assert_eq!(
        document(missing.as_bytes()).await.0,
        Err(Error::Refused(404))
    );
    let long = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n",
        (5 << 20) + 1
    );
    assert_eq!(document(long.as_bytes()).await.0, Err(Error::Unreadable));
    let mut endless = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n".to_vec();
    endless.resize(endless.len() + (5 << 20) + 1, b' ');
    assert_eq!(document(&endless).await.0, Err(Error::Unreadable));
    let (easypost, _) = stand_in().await;
    let elsewhere = easypost.document("https://example.test/a.pdf").await;
    assert_eq!(elsewhere.err(), Some(Error::Unreadable));
}
