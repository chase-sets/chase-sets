use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const SETTINGS: Settings<'static> = Settings {
    region: "us-east-1",
    access_key_id: "AKIDEXAMPLE",
    secret_access_key: "fixture/secret+key",
    from_email: " hello@example.test ",
    configuration_set: "fixture-set",
    source_arn: "arn:aws:ses:us-east-1:000000000000:identity/example.test",
};

const ACCEPTED: &str = r#"{"MessageId":"fixture-message"}"#;

fn reply(status: &str, headers: &str, body: &str) -> String {
    let length = body.len();
    format!(
        "HTTP/1.1 {status}\r\nContent-Length: {length}\r\n{headers}Connection: close\r\n\r\n{body}"
    )
}

/// Answers one request after another with `replies` and returns the result with
/// every request's head and body.
async fn sent(
    email: &Email<'_>,
    replies: &[String],
) -> (Result<Sent, Error>, Vec<(String, Value)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let ses = Ses::new(SETTINGS, Some(&base)).unwrap();
    let serve = async {
        let mut asked = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut read = Vec::new();
            let (head, length) = loop {
                assert_ne!(stream.read_buf(&mut read).await.unwrap(), 0);
                if let Some(end) = read.windows(4).position(|four| four == b"\r\n\r\n") {
                    let head = String::from_utf8(read.drain(..end + 4).collect()).unwrap();
                    let length = head
                        .to_ascii_lowercase()
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: ")?.parse().ok())
                        .unwrap();
                    break (head, length);
                }
            };
            while read.len() < length {
                assert_ne!(stream.read_buf(&mut read).await.unwrap(), 0);
            }
            // The client hangs up on a reply it refuses to read to its end.
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.shutdown().await;
            asked.push((head, serde_json::from_slice(&read).unwrap()));
        }
        asked
    };
    tokio::join!(ses.send(email), serve)
}

fn addresses(list: &[&str]) -> Vec<String> {
    list.iter().map(|text| (*text).to_owned()).collect()
}

fn email(to: &[String]) -> Email<'_> {
    Email {
        to,
        cc: &[],
        bcc: &[],
        subject: "Your order \u{2014} shipped",
        html: "<p>Hi</p>",
        text: "Hi",
        message_type: "fixture.message",
        template_id: "fixture-template",
        template_version: "2",
        criticality: "mandatory",
        idempotency_key: "ntf_1",
        correlation_id: "corr_1",
        unsubscribe_url: None,
    }
}

#[tokio::test]
async fn an_email_is_sent_as_the_incumbent_sends_it() {
    let (to, cc, bcc) = (
        addresses(&["a@example.test", "b@example.test"]),
        addresses(&["c@example.test"]),
        addresses(&["d@example.test"]),
    );
    let plain = email(&to);
    let copied = Email {
        cc: &cc,
        bcc: &bcc,
        ..plain
    };
    let (result, mut asked) = sent(&plain, &[reply("200 OK", "", ACCEPTED)]).await;
    let expected = Sent {
        message_id: "fixture-message".into(),
        attempts: 1,
    };
    assert_eq!(result, Ok(expected));
    let (head, body) = asked.remove(0);
    let pair = |name: &str, value: &str| json!({ "Name": name, "Value": value });
    let text = |data: &str| json!({ "Data": data, "Charset": "UTF-8" });
    let mut whole = json!({
        "FromEmailAddress": "Chase Sets <hello@example.test>",
        "Destination": { "ToAddresses": ["a@example.test", "b@example.test"] },
        "Content": { "Simple": {
            "Subject": text("Your order \u{2014} shipped"),
            "Body": { "Html": text("<p>Hi</p>"), "Text": text("Hi") },
            "Headers": [
                pair("X-ChaseSets-Message-Type", "fixture.message"),
                pair("X-ChaseSets-Template-Id", "fixture-template"),
                pair("X-ChaseSets-Template-Version", "2"),
                pair("X-ChaseSets-Idempotency-Key", "ntf_1"),
                pair("X-ChaseSets-Correlation-Id", "corr_1"),
            ],
        } },
        "EmailTags": [
            pair("message_type", "fixture.message"),
            pair("template_id", "fixture-template"),
            pair("criticality", "mandatory"),
        ],
        "ConfigurationSetName": SETTINGS.configuration_set,
        "FromEmailAddressIdentityArn": SETTINGS.source_arn,
    });
    assert_eq!(body, whole);

    let line = |name: &str| {
        head.lines()
            .find_map(|line| {
                let (key, value) = line.split_once(": ")?;
                key.eq_ignore_ascii_case(name).then(|| value.to_owned())
            })
            .unwrap()
    };
    assert!(head.starts_with("POST /v2/email/outbound-emails HTTP/1.1\r\n"));
    assert_eq!(line("content-type"), TYPE);
    let date = line("x-amz-date");
    let credential = format!(
        "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/{}/us-east-1/ses/aws4_request, ",
        &date[..8]
    );
    let authorization = line("authorization");
    assert!(authorization.starts_with(&credential), "{authorization}");
    assert!(authorization.contains("SignedHeaders=content-type;host;x-amz-date, Signature="));
    assert!(!head.contains(SETTINGS.secret_access_key));

    whole["Destination"]["CcAddresses"] = json!(cc);
    whole["Destination"]["BccAddresses"] = json!(bcc);
    let (_, asked) = sent(&copied, &[reply("200 OK", "", ACCEPTED)]).await;
    assert_eq!(asked[0].1, whole);
}

/// The host a request signs is the one it is sent to, or AWS refuses it.
#[tokio::test]
async fn the_signed_host_is_the_one_asked() {
    let to = addresses(&["a@example.test"]);
    let (_, asked) = sent(&email(&to), &[reply("200 OK", "", ACCEPTED)]).await;
    let host = asked[0].0.lines().find_map(|line| {
        line.to_ascii_lowercase()
            .strip_prefix("host: ")
            .map(str::to_owned)
    });
    let ses = Ses::new(SETTINGS, Some(&format!("http://{}", host.clone().unwrap()))).unwrap();
    assert_eq!(Some(ses.host), host);
    let own = Ses::new(SETTINGS, None).unwrap();
    assert_eq!(own.host, "email.us-east-1.amazonaws.com");
    assert_eq!(
        own.url.as_str(),
        "https://email.us-east-1.amazonaws.com/v2/email/outbound-emails"
    );
}

/// `post-x-www-form-urlencoded` of AWS's Signature Version 4 test suite.
#[test]
fn a_request_is_signed_as_aws_signs_its_own_example() {
    let at = DateTime::parse_from_rfc3339("2015-08-30T12:36:00Z")
        .unwrap()
        .to_utc();
    let signed = signature(
        "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        at,
        "20150830/us-east-1/service/aws4_request",
        "/",
        &[
            ("content-type", "application/x-www-form-urlencoded"),
            ("host", "example.amazonaws.com"),
            ("x-amz-date", "20150830T123600Z"),
        ],
        "Param1=value1",
    );
    assert_eq!(
        signed,
        "ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a"
    );
}

#[tokio::test]
async fn only_an_email_ses_did_not_take_is_tried_again() {
    let to = addresses(&["a@example.test"]);
    let email = email(&to);
    let busy = reply(
        "429 Too Many Requests",
        "x-amzn-ErrorType: TooManyRequestsException:http://example.test/\r\n",
        "{}",
    );
    let down = reply("503 Service Unavailable", "", "");
    let (result, asked) = sent(
        &email,
        &[busy.clone(), down.clone(), reply("200 OK", "", ACCEPTED)],
    )
    .await;
    assert_eq!(result.unwrap().attempts, 3);
    assert_eq!(asked.len(), 3);
    assert_eq!(asked[0].1, asked[2].1);

    let (result, _) = sent(&email, &[down.clone(), down, busy]).await;
    let kind = "TooManyRequestsException".to_owned();
    assert_eq!(result, Err(Error::Refused(429, Some(kind))));

    let rejected = "x-amzn-ErrorType: MessageRejected\r\n";
    let odd = "x-amzn-ErrorType: a@example.test refused\r\n";
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{";
    let long = " ".repeat(LARGEST_REPLY + 1);
    for (text, error, code) in [
        (
            reply(
                "400 Bad Request",
                rejected,
                r#"{"message":"a@example.test"}"#,
            ),
            Error::Refused(400, Some("MessageRejected".into())),
            "ses-refused-400-MessageRejected",
        ),
        (
            reply("403 Forbidden", odd, ""),
            Error::Refused(403, None),
            "ses-refused-403",
        ),
        (
            reply("302 Found", "Location: http://127.0.0.1:1/\r\n", ""),
            Error::Refused(302, None),
            "ses-refused-302",
        ),
        (
            reply("200 OK", "", "{}"),
            Error::Unreadable,
            "ses-unreadable",
        ),
        (
            reply("200 OK", "", r#"{"MessageId":""}"#),
            Error::Unreadable,
            "ses-unreadable",
        ),
        (
            reply("200 OK", "", &long),
            Error::Unreadable,
            "ses-unreadable",
        ),
        (cut.to_owned(), Error::NoReply, "ses-no-reply"),
        (String::new(), Error::NoReply, "ses-no-reply"),
    ] {
        // A second request would wait for an answer that never comes.
        let (result, asked) = sent(&email, &[text]).await;
        assert_eq!(asked.len(), 1);
        assert_eq!(error.to_string(), code);
        assert_eq!(result, Err(error));
    }

    let closed = {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        format!("http://{}", listener.local_addr().unwrap())
    };
    let ses = Ses::new(SETTINGS, Some(&closed)).unwrap();
    assert_eq!(ses.send(&email).await, Err(Error::Unreachable));
    assert_eq!(Error::Unreachable.to_string(), "ses-unreachable");
}

/// Its reader may have stopped it meanwhile, so whoever sends it asks again first.
#[tokio::test]
async fn an_email_that_can_be_stopped_gets_one_request() {
    let to = addresses(&["a@example.test"]);
    let news = Email {
        unsubscribe_url: Some("https://example.test/unsubscribe?key=ab"),
        ..email(&to)
    };
    for status in ["429 Too Many Requests", "503 Service Unavailable"] {
        // A second request would wait for an answer that never comes.
        let (result, asked) = sent(&news, &[reply(status, "", "")]).await;
        let code = status[..3].parse().unwrap();
        assert_eq!(result, Err(Error::Refused(code, None)));
        assert_eq!(asked.len(), 1);
    }
}

#[test]
fn a_send_ends_within_its_limit() {
    assert!(RETRY + REQUEST <= LIMIT);
}

#[test]
fn only_settings_that_can_be_sent_are_taken() {
    let from = |from_email| {
        Ses::new(
            Settings {
                from_email,
                ..SETTINGS
            },
            None,
        )
        .map(|ses| ses.from)
    };
    assert_eq!(
        from("a@example.test").unwrap(),
        "Chase Sets <a@example.test>"
    );
    assert_eq!(
        from(" Shop <a@example.test> ").unwrap(),
        "Shop <a@example.test>"
    );
    for wrong in [
        "",
        " ",
        "Chase Sets",
        "a@example.test\r\nBcc: b@example.test",
    ] {
        assert!(from(wrong).is_none(), "{wrong:?}");
    }
    let taken = |change: fn(&mut Settings<'static>)| {
        let mut settings = SETTINGS;
        change(&mut settings);
        Ses::new(settings, None).is_some()
    };
    assert!(taken(|_| ()));
    assert!(!taken(|s| s.region = ""));
    assert!(!taken(|s| s.region = "example.test/"));
    assert!(!taken(|s| s.access_key_id = ""));
    assert!(!taken(|s| s.access_key_id = "a key"));
    assert!(!taken(|s| s.secret_access_key = ""));
    assert!(!taken(|s| s.configuration_set = ""));
    assert!(!taken(|s| s.source_arn = ""));
    for base in [
        "http://localhost:8025",
        "http://[::1]:8025",
        "https://ses.example.test",
    ] {
        assert!(Ses::new(SETTINGS, Some(base)).is_some(), "{base}");
    }
    for base in [
        "",
        "http://ses.example.test",
        "https://user@example.test",
        "https://example.test/v2",
    ] {
        assert!(Ses::new(SETTINGS, Some(base)).is_none(), "{base}");
    }
}

#[tokio::test]
async fn an_email_that_can_be_stopped_says_so_to_the_mail_program() {
    let to = addresses(&["a@example.test"]);
    let news = Email {
        unsubscribe_url: Some("https://example.test/unsubscribe?key=ab"),
        ..email(&to)
    };
    let (_, asked) = sent(&news, &[reply("200 OK", "", ACCEPTED)]).await;
    let headers = asked[0].1["Content"]["Simple"]["Headers"]
        .as_array()
        .unwrap();
    assert_eq!(headers.len(), 7);
    assert_eq!(
        headers[5..],
        [
            json!({ "Name": "List-Unsubscribe", "Value": "<https://example.test/unsubscribe?key=ab>" }),
            json!({ "Name": "List-Unsubscribe-Post", "Value": "List-Unsubscribe=One-Click" }),
        ]
    );
}

#[test]
fn the_incumbent_still_builds_the_same_email() {
    let gateway = include_str!("../../index.ts");
    for line in [
        "{ Name: \"X-ChaseSets-Message-Type\", Value: message.messageType },",
        "{ Name: \"X-ChaseSets-Template-Id\", Value: message.templateId },",
        "{ Name: \"X-ChaseSets-Template-Version\", Value: String(message.templateVersion) },",
        "{ Name: \"X-ChaseSets-Idempotency-Key\", Value: message.idempotencyKey },",
        "{ Name: \"X-ChaseSets-Correlation-Id\", Value: message.correlationId },",
        "{ Name: \"List-Unsubscribe\", Value: `<${rendered.unsubscribeUrl}>` },",
        "{ Name: \"List-Unsubscribe-Post\", Value: \"List-Unsubscribe=One-Click\" },",
        "{ Name: \"message_type\", Value: message.messageType },",
        "{ Name: \"template_id\", Value: message.templateId },",
        "{ Name: \"criticality\", Value: message.criticality },",
        "if (normalizedEmail.includes(\"<\") && normalizedEmail.includes(\">\")) {",
        "normalizeOptional(displayName) ?? \"Chase Sets\";",
        "idempotencyKey: delivery.deliveryId,",
    ] {
        assert!(gateway.contains(line), "{line}");
    }
}
