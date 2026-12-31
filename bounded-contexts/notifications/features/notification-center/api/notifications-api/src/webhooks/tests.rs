//! What the routes make of a request, with a stand-in for Amazon SNS. The certificate's key was thrown
//! away after it had signed the two texts here.

use super::*;
use chase_sets_api_mounts::{Body, Commits, Limits, Params, Query};
use http::HeaderMap;
use std::{
    collections::HashMap,
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const CERTIFICATE: &str = include_str!("tests/certificate.pem");
const TOLD: &str = r#"{"eventType":"Bounce","mail":{"messageId":"m-1","timestamp":"2026-12-30T11:00:00.000Z","destination":["a@b.test"]}}"#;
const TOLD_1: &str = "fBI+1QYAO0FpHAWJ/zqLFXNbQk8IaYomzufOOktyYw3SEHBwcE5X1GG4QM46WIBg7gLaDmXvhjIjuGitupk5+UTqcn0u4vRMf6Fj+Phakry3uM0asCE6dnpiYyGkdT3a///PlMMmE54HYV2W9QE8I0HDYztKBrBT26PgW6rCuZsO6ijDrS3RD6ifIZ7UPYsVhwRW5FaVlupd83F8ylhNwsS3N5tiuhWLcYKNsEWSKQe5kj0xCq/qohsAlK6dhBXGw+Ehvz4TBGxjnGY5SSwev+8jxv2E7FLIUnpIx2kB8yOzdsyqJ5kC/qtGVjpHil73IykoOd5P1bWqwfPHi1Iecw==";
const TOLD_2: &str = "lfZtFFz5Xxarey91nnM5d3Yxt+aHv17MaRglJ0nkEHVOewjN/8eFDMDhtEtjvRwFOL61yrSIMp+m45iAQfXioVbwzAx5SYkfuXm+8FcDtmBHOrWqF4UtApAn87bXaFhu+QlSx8/ajBItE2nkLDiu5XQeUmUZupqnAu7Iiocqr1OgNPcuwOgCvb0EnHAJ/XvfGZgQ0h5njhqK/8K+9DpwFbvBBNwyi+n9YSD0d9X4oTqItHaok9h6nqevfBG1n3SMGb6Zi9TQ2/5boIM7dHNtJZEywAxoqvqBg44l/9OtVqYK2wTUGKyt3mWuitNRjCaiyoJ+K84ZLQV7MYX3oRBkJw==";
const ASKED_2: &str = "i/MRkBaoS2M3qtZtB3eJUfiQDMapYgXZF+es3XwTvRfZfX//iUcISdaIHdep9SglOsYqjJ14Snkin8+g6ZQ73Ov8cch7y0Av5+ib2nEyoTBBeh92Wv1cto3Gf5Cit2wdkFFHFUEreuGVTUiw5+JAir0AHdKrstr2B7u2QG2MAZWwYp07lSymVGsUelsLBGGSYGhAuW/9SWsZ5jYNtjwketKenzjYUhWUgV63kTRAV71IEqKhH5SuV20y5DSa++KofIMcvORPoMXIPH0K/Hq3vPUVl9rr+c3AhTsY4CIeDPn/vwwU+6tkgk31UoazQXq0Zb4wEuU/5RN5709cCndkGw==";

fn notification(version: &str, signature: &str) -> serde_json::Value {
    json!({
        "Type": "Notification",
        "Message": TOLD,
        "MessageId": "1",
        "Timestamp": "2026-12-30T11:00:01.000Z",
        "TopicArn": "arn:aws:sns:us-east-1:1:t",
        "SignatureVersion": version,
        "Signature": signature,
        "SigningCertURL": "https://sns.us-east-1.amazonaws.com/SimpleNotificationService-0a.pem",
    })
}

fn confirmation() -> serde_json::Value {
    let mut asked = notification("2", ASKED_2);
    for (name, value) in [
        ("Type", "SubscriptionConfirmation"),
        ("Message", "You have chosen to subscribe."),
        ("MessageId", "2"),
        ("Token", "k"),
        (
            "SubscribeURL",
            "https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&Token=k",
        ),
    ] {
        asked[name] = value.into();
    }
    asked
}

/// Answers what its function makes of a request's path, and counts the requests.
async fn stand_in(answer: fn(&str) -> (u16, String)) -> (Sns, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::new(AtomicUsize::new(0));
    let counted = asked.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(socket.read_u8().await.unwrap());
            }
            counted.fetch_add(1, Ordering::SeqCst);
            let request = String::from_utf8(request).unwrap();
            let (status, body) = answer(request.split(' ').nth(1).unwrap());
            let head = format!(
                "HTTP/1.1 {status} A\r\nlocation: /b.pem\r\ncontent-length: {}\r\n\r\n",
                body.len()
            );
            // A caller may leave before the end of what is too large.
            let _ = socket.write_all((head + &body).as_bytes()).await;
        }
    });
    (Sns::new(sns::stand_in(&at), None), asked)
}

async fn message(sns: &Sns, sent: &serde_json::Value) -> Result<Option<String>, Stop> {
    sns.message(sent.to_string().as_bytes()).await
}

fn refused(told: Result<Option<String>, Stop>) -> String {
    match told {
        Err(Stop::Refused(why)) => why,
        other => panic!("not refused: {other:?}"),
    }
}

#[tokio::test]
async fn a_message_counts_with_the_signature_of_sns_and_its_key_is_kept() {
    let (sns, asked) = stand_in(|path| {
        assert_eq!(path, "/SimpleNotificationService-0a.pem");
        (200, CERTIFICATE.to_owned())
    })
    .await;
    for (version, signature) in [("1", TOLD_1), ("2", TOLD_2), ("2", TOLD_2)] {
        let told = message(&sns, &notification(version, signature)).await;
        assert_eq!(told, Ok(Some(TOLD.to_owned())));
    }
    assert_eq!(asked.load(Ordering::SeqCst), 1);

    let failed = "SNS notification signature verification failed.";
    for (version, signature) in [("1", TOLD_2), ("2", TOLD_1), ("2", "bm8="), ("2", "?")] {
        let told = message(&sns, &notification(version, signature)).await;
        assert_eq!(refused(told), failed);
    }
    for field in ["Message", "MessageId", "Timestamp", "TopicArn", "Subject"] {
        let mut other = notification("2", TOLD_2);
        other[field] = "other".into();
        assert_eq!(refused(message(&sns, &other).await), failed, "{field}");
    }
    assert_eq!(asked.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn whoever_waited_for_a_place_uses_the_key_another_fetched() {
    let (sns, asked) = stand_in(|_| (200, CERTIFICATE.to_owned())).await;
    let sent = notification("2", TOLD_2);
    let mut all = tokio::task::JoinSet::new();
    let sns = Arc::new(sns);
    for _ in 0..20 {
        let (sns, sent) = (sns.clone(), sent.clone());
        all.spawn(async move { message(&sns, &sent).await });
    }
    for told in all.join_all().await {
        assert_eq!(told, Ok(Some(TOLD.to_owned())));
    }
    assert!(asked.load(Ordering::SeqCst) <= 4);
}

#[tokio::test]
async fn a_key_nothing_was_signed_with_is_not_kept() {
    let (sns, asked) = stand_in(|_| (200, CERTIFICATE.to_owned())).await;
    for _ in 0..2 {
        refused(message(&sns, &notification("2", TOLD_1)).await);
    }
    assert_eq!(asked.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn an_envelope_that_lacks_something_asks_sns_nothing() {
    let (sns, asked) = stand_in(|_| (200, CERTIFICATE.to_owned())).await;
    for (field, value, why) in [
        (
            "Type",
            json!(1),
            "SES email webhooks must be delivered through a signed SNS notification.",
        ),
        (
            "Message",
            json!(null),
            "SES email webhooks must be delivered through a signed SNS notification.",
        ),
        (
            "Message",
            json!(""),
            "SNS notification field 'Message' is required.",
        ),
        (
            "Signature",
            json!(""),
            "SNS notification field 'Signature' is required.",
        ),
        (
            "TopicArn",
            json!(["a"]),
            "SNS notification field 'TopicArn' is required.",
        ),
        (
            "SignatureVersion",
            json!("3"),
            "The SNS signature version is not supported.",
        ),
        (
            "SignatureVersion",
            json!(2),
            "SNS notification field 'SignatureVersion' is required.",
        ),
        (
            "SigningCertURL",
            json!("https://sns.example/SimpleNotificationService-0a.pem"),
            "SNS notification signing certificate URL is not trusted.",
        ),
    ] {
        let mut sent = notification("2", TOLD_2);
        sent[field] = value;
        assert_eq!(refused(message(&sns, &sent).await), why);
    }
    for sent in ["", "null", "[]", "{}", TOLD] {
        assert!(
            matches!(sns.message(sent.as_bytes()).await, Err(Stop::Refused(_))),
            "{sent}"
        );
    }
    assert_eq!(asked.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn another_topic_asks_sns_nothing() {
    let (mut sns, asked) = stand_in(|_| (200, CERTIFICATE.to_owned())).await;
    sns.takes_only("arn:aws:sns:us-east-1:000000000000:t");
    for sent in [notification("2", TOLD_2), confirmation()] {
        let why = refused(message(&sns, &sent).await);
        assert_eq!(why, "The email notice is from another topic.");
    }
    assert_eq!(asked.load(Ordering::SeqCst), 0);
    sns.takes_only("arn:aws:sns:us-east-1:1:t");
    let told = message(&sns, &notification("2", TOLD_2)).await;
    assert_eq!(told, Ok(Some(TOLD.to_owned())));
}

#[tokio::test]
async fn a_subscription_is_confirmed_once_it_is_known_to_be_sns_s() {
    let (sns, asked) = stand_in(|path| match path {
        "/SimpleNotificationService-0a.pem" => (200, CERTIFICATE.to_owned()),
        "/?Action=ConfirmSubscription&Token=k" => (200, "<ok/>".to_owned()),
        _ => panic!("another address"),
    })
    .await;
    assert_eq!(message(&sns, &confirmation()).await, Ok(None));
    assert_eq!(asked.load(Ordering::SeqCst), 2);
    let mut other = confirmation();
    other["Token"] = "l".into();
    refused(message(&sns, &other).await);
    assert_eq!(asked.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn what_sns_cannot_answer_now_is_not_the_caller_s_fault() {
    type Says = fn(&str) -> (u16, String);
    let answers: [Says; 7] = [
        |_| (500, String::new()),
        |_| (429, String::new()),
        |_| (302, String::new()),
        |_| (404, String::new()),
        |_| (200, "a".repeat(70_000)),
        |_| {
            (
                200,
                "-----BEGIN CERTIFICATE-----\nYQ==\n-----END CERTIFICATE-----".to_owned(),
            )
        },
        |_| (200, String::new()),
    ];
    for (number, answer) in answers.into_iter().enumerate() {
        let (sns, asked) = stand_in(answer).await;
        let told = message(&sns, &notification("2", TOLD_2)).await;
        assert!(matches!(told, Err(Stop::Failed(_))), "{number}");
        assert_eq!(asked.load(Ordering::SeqCst), 1, "{number}");
    }
    let nobody = Sns::new(sns::stand_in("http://127.0.0.1:1"), None);
    let told = message(&nobody, &notification("2", TOLD_2)).await;
    assert!(matches!(told, Err(Stop::Failed(_))));
}

fn twilio(query: &str, signature: Option<&str>, form: &str) -> Result<Option<Event>, Stop> {
    let parts = Parts {
        origin: Some("https://shop.example".to_owned()),
        path: MESSAGES,
        query: query.to_owned(),
        signature: signature.map(str::to_owned),
    };
    Twilio::new("token").event(&parts, form.as_bytes(), "2026-12-30T12:00:00.000Z".into())
}

const QUERY: &str = "deliveryId=dlv+1&q='a";
const SIGNATURE: &str = "BvJjRX8SKkqJl3MuuMN1/Ud8EcQ=";

#[test]
fn twilio_signs_the_address_and_the_sorted_form() {
    let form = "To=%2B15550001&MessageStatus=sent&MessageStatus=delivered&MessageSid=SM1";
    let event = twilio(QUERY, Some(&format!(" {SIGNATURE} ")), form)
        .unwrap()
        .unwrap();
    assert_eq!(
        event.payload().to_string(),
        concat!(
            r#"{"providerEventId":"twilio:SM1:delivery-status:delivered","providerName":"twilio","#,
            r#""eventKind":"delivery-status","providerMessageId":"SM1","deliveryId":"dlv 1","#,
            r#""status":"delivered","failureCode":null,"failureMessage":null,"fromPhoneNumber":null,"#,
            r#""toPhoneNumber":"+15550001","body":null,"occurredAt":"2026-12-30T12:00:00.000Z","#,
            r#""receivedAt":"2026-12-30T12:00:00.000Z"}"#
        )
    );
    for (query, signature, form) in [
        ("deliveryId=dlv+2&q='a", Some(SIGNATURE), form),
        (QUERY, Some("BvJjRX8SKkqJl3MuuMN1/Ud8EcR="), form),
        (QUERY, Some("BvJj"), form),
        (QUERY, Some(SIGNATURE), "MessageSid=SM1"),
        (QUERY, Some(" "), form),
        (QUERY, None, form),
    ] {
        assert!(matches!(
            twilio(query, signature, form),
            Err(Stop::Refused(_))
        ));
    }
}

/// What the route answers with a database that never does.
async fn answered(
    settings: &[(&'static str, &str)],
    path: &'static str,
    body: Vec<u8>,
) -> Result<(u16, String), Failed> {
    let pool = Pool::new(
        "postgresql://nowhere.invalid/none",
        chase_sets_event_store::Limits {
            connections: 1,
            idle: Duration::ZERO,
            wait: Duration::from_millis(50),
            idle_transaction: None,
        },
    );
    let settings = settings
        .iter()
        .map(|(name, value)| (*name, (*value).to_owned()));
    let hosted = Hosted::new(
        HashMap::from([(NOTIFICATIONS, pool.clone())]),
        settings.collect(),
        Arc::new(Limits::new(pool)),
    );
    let call = Call {
        caller: None,
        params: Params::default(),
        query: Query::parse(None),
        headers: HeaderMap::new(),
        body: Body::new(async move { Ok(body.into()) }),
        trace: None,
        commits: Commits::default(),
    };
    let rule = CONTEXT
        .mount
        .rules
        .iter()
        .find(|rule| rule.path == path)
        .unwrap();
    let answer = (CONTEXT.answers)(&hosted).answer(rule, call).await?;
    Ok((answer.status.as_u16(), answer.body.to_string()))
}

#[tokio::test]
async fn messages_are_ignored_where_twilio_sends_none() {
    let ignored = Ok((200, r#"{"status":"ignored"}"#.to_owned()));
    let form = || b"MessageSid=SM1".to_vec();
    assert_eq!(answered(&[], MESSAGES, form()).await, ignored);
    let sends = [(settings::PROVIDER, "twilio"), (settings::TOKEN, "token")];
    assert_eq!(answered(&sends[1..], MESSAGES, form()).await, ignored);
    let told =
        r#"{"error":{"code":"validation_failed","message":"Mobile message webhook failed."}}"#;
    assert_eq!(
        answered(&sends, MESSAGES, form()).await,
        Ok((400, told.to_owned()))
    );
    let told = told.replace("Mobile message", "Email");
    assert_eq!(answered(&[], EMAIL, form()).await, Ok((400, told)));
}

#[tokio::test]
async fn an_event_that_could_not_be_kept_is_no_refusal() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let head = format!(
            "HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n",
            CERTIFICATE.len()
        );
        socket
            .write_all((head + CERTIFICATE).as_bytes())
            .await
            .unwrap();
        let mut rest = Vec::new();
        socket.read_to_end(&mut rest).await.unwrap();
    });
    let sent = notification("2", TOLD_2).to_string().into_bytes();
    let told = answered(&[(settings::STAND_IN, &at)], EMAIL, sent).await;
    assert!(told.is_err(), "{told:?}");
}
