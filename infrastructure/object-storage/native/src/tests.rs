use super::{xml::parse, *};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

const SETTINGS: Settings<'static> = Settings {
    bucket: "fixture-bucket",
    region: "nyc3",
    endpoint: None,
    access_key_id: "AKIDFIXTURE",
    secret_access_key: "fixture/secret+key",
    path_style: false,
};
const EMPTY: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

fn keys() -> Vec<String> {
    [
        "support-evidence/sup_1/sea_a/00ff.jpg",
        "support-evidence/sup_1/sea_b/11ff.webp",
    ]
    .map(str::to_owned)
    .to_vec()
}

fn reply(status: &str, body: &str) -> String {
    let length = body.len();
    format!("HTTP/1.1 {status}\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n{body}")
}

fn error(code: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Error><Code>{code}</Code><Message>fixture</Message><RequestId>r</RequestId></Error>"
    )
}

fn report(entries: &str) -> String {
    let body = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<DeleteResult xmlns=\"{NAMESPACE}\">{entries}</DeleteResult>"
    );
    reply("200 OK", &body)
}

fn deleted(key: &str) -> String {
    format!("<Deleted><Key>{key}</Key></Deleted>")
}

fn kept(key: &str, code: &str) -> String {
    format!("<Error><Key>{key}</Key><Code>{code}</Code><Message>fixture</Message></Error>")
}

fn both() -> String {
    let keys = keys();
    report(&(deleted(&keys[0]) + &deleted(&keys[1])))
}

/// Runs `work` against a bucket that gives `replies` one after another, an empty
/// one by hanging up, and returns its result with every request's head and body.
/// A request beyond the last reply finds no one, so it cannot go unnoticed.
async fn asked<T>(
    replies: &[String],
    work: impl AsyncFnOnce(Bucket) -> T,
) -> (T, Vec<(String, String)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let mut bucket = Bucket::new(Settings {
        endpoint: Some(&endpoint),
        ..SETTINGS
    })
    .unwrap();
    bucket.pause = Duration::from_millis(1);
    let serve = async move {
        let mut asked = Vec::new();
        for reply in replies {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut read = Vec::new();
            let head = loop {
                assert_ne!(stream.read_buf(&mut read).await.unwrap(), 0);
                if let Some(end) = read.windows(4).position(|four| four == b"\r\n\r\n") {
                    break String::from_utf8(read.drain(..end + 4).collect()).unwrap();
                }
            };
            let length = line(&head, "content-length").map_or(0, |text| text.parse().unwrap());
            while read.len() < length {
                assert_ne!(stream.read_buf(&mut read).await.unwrap(), 0);
            }
            // The client hangs up on a reply it does not read to its end.
            let _ = stream.write_all(reply.as_bytes()).await;
            let _ = stream.shutdown().await;
            asked.push((head, String::from_utf8(read).unwrap()));
        }
        drop(listener);
        asked
    };
    tokio::join!(work(bucket), serve)
}

fn line(head: &str, name: &str) -> Option<String> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(": ")?;
        key.eq_ignore_ascii_case(name).then(|| value.to_owned())
    })
}

/// The worked examples of "Signature Calculations for the Authorization Header"
/// in the S3 API reference.
#[test]
fn a_request_is_signed_as_aws_signs_its_own_examples() {
    let at = DateTime::parse_from_rfc3339("2013-05-24T00:00:00Z")
        .unwrap()
        .to_utc();
    let host = ("host", "examplebucket.s3.amazonaws.com");
    let payload = ("x-amz-content-sha256", EMPTY);
    let date = ("x-amz-date", "20130524T000000Z");
    for (path, query, headers, names, signature) in [
        (
            "/test.txt",
            "",
            vec![host, ("range", "bytes=0-9"), payload, date],
            "host;range;x-amz-content-sha256;x-amz-date",
            "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
        ),
        (
            "/",
            "lifecycle=",
            vec![host, payload, date],
            "host;x-amz-content-sha256;x-amz-date",
            "fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543",
        ),
        (
            "/",
            "max-keys=2&prefix=J",
            vec![host, payload, date],
            "host;x-amz-content-sha256;x-amz-date",
            "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7",
        ),
    ] {
        let signed = Signed {
            method: "GET",
            path,
            query,
            headers: &headers,
            payload: EMPTY,
        };
        assert_eq!(
            signed.authorization(
                at,
                "us-east-1",
                "AKIAIOSFODNN7EXAMPLE",
                "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
            ),
            format!(
                "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders={names}, Signature={signature}"
            )
        );
    }
}

/// The digests are Node's of the same text.
#[tokio::test]
async fn a_delete_names_every_key_and_signs_what_it_sends() {
    let keys = keys();
    let (result, asked) = asked(&[both()], async |bucket| bucket.delete(&keys).await).await;
    assert_eq!(result, Ok(()));
    let (head, body) = &asked[0];
    assert!(head.starts_with("POST /fixture-bucket/?delete= HTTP/1.1\r\n"));
    assert_eq!(
        body,
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><Delete xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\"><Object><Key>support-evidence/sup_1/sea_a/00ff.jpg</Key></Object><Object><Key>support-evidence/sup_1/sea_b/11ff.webp</Key></Object><Quiet>false</Quiet></Delete>"
    );
    let line = |name: &str| line(head, name).unwrap();
    assert_eq!(line("content-type"), "application/xml");
    assert_eq!(line("content-md5"), "/2fgDDWC6e4G7FDpqNLazw==");
    let payload = "5c40da56394248ff62f3a470a16d3baf1f4d8c0b35142bda3b0545c09c6a3395";
    assert_eq!(line("x-amz-content-sha256"), payload);
    let (host, date) = (line("host"), line("x-amz-date"));
    let at = DateTime::parse_from_str(&format!("{date}+0000"), "%Y%m%dT%H%M%SZ%z")
        .unwrap()
        .to_utc();
    let signed = Signed {
        method: "POST",
        path: "/fixture-bucket/",
        query: "delete=",
        headers: &[
            ("content-md5", "/2fgDDWC6e4G7FDpqNLazw=="),
            ("content-type", "application/xml"),
            ("host", &host),
            ("x-amz-content-sha256", payload),
            ("x-amz-date", &date),
        ],
        payload,
    };
    assert_eq!(
        line("authorization"),
        signed.authorization(
            at,
            "nyc3",
            SETTINGS.access_key_id,
            SETTINGS.secret_access_key
        )
    );
    assert!(!head.contains(SETTINGS.secret_access_key));
}

#[tokio::test]
async fn a_key_is_gone_only_when_the_bucket_says_there_is_no_such_key() {
    let gone = reply("404 Not Found", &error("NoSuchKey"));
    let keys = keys();
    let (result, asked_for) = asked(&[gone.clone(), gone.clone()], async |bucket| {
        bucket.absent(&keys).await
    })
    .await;
    assert_eq!(result, Ok(true));
    let first = &asked_for[0].0;
    assert!(first.starts_with(&format!("GET /fixture-bucket/{} HTTP/1.1\r\n", keys[0])));
    assert!(asked_for[1].0.contains(&keys[1]));
    assert_eq!(line(first, "x-amz-content-sha256").unwrap(), EMPTY);
    assert!(
        line(first, "authorization")
            .unwrap()
            .contains("SignedHeaders=host;x-amz-content-sha256;x-amz-date,")
    );

    // Still there, whatever its bytes; the second key is not asked for.
    for there in [reply("200 OK", "bytes"), reply("204 No Content", "")] {
        let (result, _) = asked(&[there], async |bucket| bucket.absent(&keys).await).await;
        assert_eq!(result, Ok(false));
    }
    let (result, _) = asked(&[gone, reply("200 OK", "bytes")], async |bucket| {
        bucket.absent(&keys).await
    })
    .await;
    assert_eq!(result, Ok(false));

    for (answer, fault) in [
        (
            reply("404 Not Found", &error("NoSuchBucket")),
            Fault::Provider,
        ),
        (reply("404 Not Found", ""), Fault::Provider),
        (
            reply("404 Not Found", "<html>nothing here</html>"),
            Fault::Provider,
        ),
        (
            reply("403 Forbidden", &error("AccessDenied")),
            Fault::Denied,
        ),
        (
            reply("301 Moved Permanently", &error("PermanentRedirect")),
            Fault::Provider,
        ),
        (reply("410 Gone", &error("NoSuchKey")), Fault::Provider),
        (
            reply("404 Not Found", &" ".repeat(LARGEST_REPLY + 1)),
            Fault::Invalid,
        ),
    ] {
        // Not asked again: a second request would find no one and be a transport fault.
        let (result, _) = asked(&[answer], async |bucket| bucket.absent(&keys).await).await;
        assert_eq!(result, Err(fault));
    }
}

#[tokio::test]
async fn a_delete_counts_only_with_one_report_for_every_key() {
    let keys = keys();
    let (a, b) = (&keys[0], &keys[1]);
    let odd = "<Deleted/><Error><Message>x</Message></Error>";
    for (entries, result) in [
        (deleted(b) + &deleted(a), Ok(())),
        (deleted(a) + &kept(b, "NoSuchKey"), Ok(())),
        (deleted(a) + odd + &deleted(b) + &deleted("c"), Ok(())),
        (deleted(a), Err(Fault::Invalid)),
        (String::new(), Err(Fault::Invalid)),
        (deleted(a) + &deleted(b) + &deleted(b), Err(Fault::Invalid)),
        (
            deleted(a) + &deleted(b) + &kept(b, "AccessDenied"),
            Err(Fault::Invalid),
        ),
        (
            deleted(a) + &format!("<Deleted><Key>{a}</Key><Key>{b}</Key></Deleted>"),
            Err(Fault::Invalid),
        ),
        (deleted(a) + &deleted(&format!(" {b}")), Err(Fault::Invalid)),
        (deleted(a) + &kept(b, "AccessDenied"), Err(Fault::Denied)),
        (deleted(a) + &kept(b, "SlowDown"), Err(Fault::Throttled)),
        (deleted(a) + &kept(b, "InternalError"), Err(Fault::Provider)),
        (
            deleted(a) + &format!("<Error><Key>{b}</Key></Error>"),
            Err(Fault::Provider),
        ),
    ] {
        let (got, _) = asked(&[report(&entries)], async |bucket| {
            bucket.delete(&keys).await
        })
        .await;
        assert_eq!(got, result, "{entries}");
    }
    for body in ["", "nonsense", "<Deleted></Deleted>", "<DeleteResult>"] {
        let (got, _) = asked(&[reply("200 OK", body)], async |bucket| {
            bucket.delete(&keys).await
        })
        .await;
        assert_eq!(got, Err(Fault::Invalid), "{body}");
    }
}

#[tokio::test]
async fn a_public_object_is_kept_as_the_incumbent_keeps_it() {
    let object = Public {
        key: "catalog/items/cat_1/product-image/source-00ff.webp",
        bytes: b"picture",
        content_type: "image/webp",
        cache_control: "public, max-age=31536000, immutable",
    };
    let busy = reply("503 Service Unavailable", &error("SlowDown"));
    let (result, asked_for) = asked(&[busy, reply("200 OK", "")], async |bucket| {
        bucket.put(object).await
    })
    .await;
    assert_eq!(result, Ok(()));
    let (head, body) = &asked_for[1];
    assert!(head.starts_with(&format!("PUT /fixture-bucket/{} HTTP/1.1\r\n", object.key)));
    assert_eq!(body, "picture");
    let line = |name: &str| line(head, name).unwrap();
    assert_eq!(line("content-type"), object.content_type);
    assert_eq!(line("cache-control"), object.cache_control);
    assert_eq!(line("x-amz-acl"), "public-read");
    assert_eq!(line("content-length"), "7");
    assert_eq!(line("x-amz-content-sha256"), hex(&Sha256::digest(body)));
    let covered =
        "SignedHeaders=cache-control;content-type;host;x-amz-acl;x-amz-content-sha256;x-amz-date,";
    assert!(line("authorization").contains(covered));

    let store = include_str!("../../index.ts");
    for line in [
        "...(input.visibility === \"private\" ? {} : { ACL: \"public-read\" as const }),",
        "ContentType: input.contentType,",
        "CacheControl: input.cacheControl,",
    ] {
        assert!(store.contains(line), "{line}");
    }
    for (answer, fault) in [
        (
            reply("403 Forbidden", &error("AccessDenied")),
            Fault::Denied,
        ),
        (
            reply("404 Not Found", &error("NoSuchBucket")),
            Fault::Provider,
        ),
    ] {
        let (result, _) = asked(&[answer], async |bucket| bucket.put(object).await).await;
        assert_eq!(result, Err(fault));
    }
    for key in ["", "/a", "a//b", "a/../b", "a b"] {
        let (result, _) = asked(&[], async |bucket| {
            bucket.put(Public { key, ..object }).await
        })
        .await;
        assert_eq!(result, Err(Fault::Invalid), "{key}");
    }
}

#[tokio::test]
async fn a_private_object_is_kept_for_nobody_else_to_read() {
    let object = Private {
        key: "support-evidence/sup_1/sea_a/00ff.jpg",
        bytes: b"picture",
        content_type: "image/jpeg",
    };
    let (result, asked_for) = asked(&[reply("200 OK", "")], async |bucket| {
        bucket.put_private(object).await
    })
    .await;
    assert_eq!(result, Ok(()));
    let (head, body) = &asked_for[0];
    assert!(head.starts_with(&format!("PUT /fixture-bucket/{} HTTP/1.1\r\n", object.key)));
    assert_eq!(body, "picture");
    assert_eq!(line(head, "content-type").unwrap(), object.content_type);
    assert_eq!(line(head, "cache-control").unwrap(), "private, no-store");
    assert!(!head.to_lowercase().contains("x-amz-acl"));
    let covered = "SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date,";
    assert!(line(head, "authorization").unwrap().contains(covered));
    let store = include_str!("../../private-object-store.ts");
    for line in [
        "const PRIVATE_OBJECT_CACHE_CONTROL = \"private, no-store\";",
        "if (status === 404 && errorName(raced.error) === \"NoSuchKey\") {",
    ] {
        assert!(store.contains(line), "{line}");
    }
    for (answer, found) in [
        (reply("404 Not Found", &error("NoSuchKey")), Ok(None)),
        (
            reply("404 Not Found", &error("NoSuchBucket")),
            Err(Fault::Provider),
        ),
        (reply("404 Not Found", ""), Err(Fault::Provider)),
        (
            reply("200 OK", "picture"),
            Ok(Some(Object {
                content_type: None,
                bytes: Some(b"picture".to_vec()),
            })),
        ),
    ] {
        let read = async |bucket: Bucket| bucket.private_object(object.key, 7).await;
        assert_eq!(asked(&[answer], read).await.0, found);
    }
}

#[tokio::test]
async fn an_object_is_read_whole_or_is_not_there() {
    let key = "catalog/items/cat_1/product-image/source-00ff.webp";
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 7\r\n\r\npict".to_owned();
    let (result, asked_for) = asked(&[cut, reply("200 OK", "picture")], async |bucket| {
        bucket.get(key, 7).await
    })
    .await;
    assert_eq!(result, Ok(Some(b"picture".to_vec())));
    assert!(
        asked_for[1]
            .0
            .starts_with(&format!("GET /fixture-bucket/{key} HTTP/1.1\r\n"))
    );
    for (answer, result) in [
        (reply("200 OK", "pictures"), Err(Fault::Invalid)),
        (reply("200 OK", ""), Ok(Some(Vec::new()))),
        (reply("404 Not Found", &error("NoSuchKey")), Ok(None)),
        (reply("404 Not Found", ""), Ok(None)),
        (
            reply("403 Forbidden", &error("AccessDenied")),
            Err(Fault::Denied),
        ),
    ] {
        let (got, _) = asked(&[answer], async |bucket| bucket.get(key, 7).await).await;
        assert_eq!(got, result);
    }
}

#[tokio::test]
async fn an_object_comes_with_the_type_it_was_kept_with() {
    let typed = |name: &str, length: &str, body: &str| {
        format!("HTTP/1.1 200 OK\r\n{name}{length}Connection: close\r\n\r\n{body}")
    };
    let png = "Content-Type: image/png\r\n";
    for (answer, content_type, bytes) in [
        (
            typed(png, "Content-Length: 1\r\n", "a"),
            Some("image/png"),
            Some("a"),
        ),
        (typed("", "Content-Length: 1\r\n", "a"), None, Some("a")),
        // Longer than asked for, by what the bucket says and by what comes.
        (
            typed(png, "Content-Length: 8\r\n", "pictures"),
            Some("image/png"),
            None,
        ),
        (typed(png, "", "pictures"), Some("image/png"), None),
    ] {
        let (got, _) = asked(&[answer], async |bucket| bucket.object("a/b.png", 7).await).await;
        let object = Object {
            content_type: content_type.map(str::to_owned),
            bytes: bytes.map(|text| text.as_bytes().to_vec()),
        };
        assert_eq!(got, Ok(Some(object)));
    }
}

#[tokio::test]
async fn only_what_may_pass_is_asked_again() {
    let keys = keys();
    let hung_up = String::new();
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 400\r\n\r\n<DeleteResult>".to_owned();
    for passing in [
        hung_up.clone(),
        cut,
        reply("500 Internal Server Error", &error("InternalError")),
        reply("502 Bad Gateway", ""),
        reply("503 Service Unavailable", &error("SlowDown")),
        reply("504 Gateway Timeout", ""),
        reply("429 Too Many Requests", ""),
        reply("400 Bad Request", &error("RequestTimeout")),
        // S3 can start its answer before it knows that it will fail.
        reply("200 OK", &error("InternalError")),
    ] {
        let (result, asked) = asked(&[passing.clone(), passing, both()], async |bucket| {
            bucket.delete(&keys).await
        })
        .await;
        assert_eq!(result, Ok(()));
        assert_eq!(asked[0].1, asked[2].1);
    }
    for (last, fault) in [
        (hung_up, Fault::Transport),
        (
            reply("503 Service Unavailable", &error("SlowDown")),
            Fault::Throttled,
        ),
        (reply("429 Too Many Requests", ""), Fault::Throttled),
        (reply("200 OK", &error("InternalError")), Fault::Provider),
        (reply("500 Internal Server Error", ""), Fault::Provider),
    ] {
        let busy = reply("503 Service Unavailable", "");
        let (result, _) = asked(&[busy.clone(), busy, last], async |bucket| {
            bucket.delete(&keys).await
        })
        .await;
        assert_eq!(result, Err(fault));
    }
    for (lasting, fault) in [
        (
            reply("403 Forbidden", &error("SignatureDoesNotMatch")),
            Fault::Denied,
        ),
        (
            reply("400 Bad Request", &error("InvalidDigest")),
            Fault::Provider,
        ),
        (
            reply("404 Not Found", &error("NoSuchBucket")),
            Fault::Provider,
        ),
        (
            reply("307 Temporary Redirect", &error("TemporaryRedirect")),
            Fault::Provider,
        ),
    ] {
        let (result, _) = asked(&[lasting], async |bucket| bucket.delete(&keys).await).await;
        assert_eq!(result, Err(fault));
    }
}

#[tokio::test]
async fn a_silent_bucket_is_given_up_on_in_time() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let mut bucket = Bucket::new(Settings {
        endpoint: Some(&endpoint),
        ..SETTINGS
    })
    .unwrap();
    assert_eq!((bucket.limit, bucket.pause), (LIMIT, PAUSE));
    // A request without an answer leaves time for another.
    assert!(REQUEST + PAUSE < LIMIT && PATIENT_REQUEST + PAUSE < PATIENT_LIMIT);
    bucket = bucket.patient();
    assert_eq!(
        (bucket.request, bucket.limit),
        (PATIENT_REQUEST, PATIENT_LIMIT)
    );
    bucket.limit = Duration::from_millis(200);
    let keys = keys();
    assert_eq!(bucket.delete(&keys).await, Err(Fault::Deadline));
    assert_eq!(bucket.absent(&keys).await, Err(Fault::Deadline));
    drop(listener);
    bucket.limit = LIMIT;
    assert_eq!(bucket.delete(&keys).await, Err(Fault::Transport));
}

#[tokio::test]
async fn only_distinct_plain_keys_are_sent() {
    let long = "a".repeat(LONGEST_KEY + 1);
    let bucket = Bucket::new(Settings {
        endpoint: Some("http://127.0.0.1:1"),
        ..SETTINGS
    })
    .unwrap();
    let many: Vec<String> = (0..=MOST_KEYS).map(|n| n.to_string()).collect();
    let one = |key: &str| vec![key.to_owned()];
    for keys in [
        Vec::new(),
        vec!["a".to_owned(), "b".to_owned(), "a".to_owned()],
        many,
        one(""),
        one("/a"),
        one("a/"),
        one("a//b"),
        one("a/../b"),
        one("./a"),
        one("a b"),
        one("a?b"),
        one("a%2fb"),
        one("a<b"),
        one("a\u{e9}"),
        one(&long),
    ] {
        assert_eq!(bucket.delete(&keys).await, Err(Fault::Invalid));
        assert_eq!(bucket.absent(&keys).await, Err(Fault::Invalid));
    }
    assert_eq!(sendable(&keys()), Ok(()));
    assert_eq!(sendable(&one("a..b/.c/d-e_f")), Ok(()));
}

#[test]
fn only_settings_that_can_be_used_are_taken() {
    let place = |settings: Settings<'_>| {
        Bucket::new(settings).map(|bucket| format!("{}|{}", bucket.origin, bucket.path))
    };
    let at = |endpoint: &str, path_style: bool| {
        place(Settings {
            endpoint: Some(endpoint),
            path_style,
            ..SETTINGS
        })
    };
    let spaces = "https://nyc3.digitaloceanspaces.com";
    for (found, expected) in [
        (
            place(SETTINGS),
            "https://fixture-bucket.s3.nyc3.amazonaws.com/|",
        ),
        (
            at(spaces, false),
            "https://fixture-bucket.nyc3.digitaloceanspaces.com/|",
        ),
        (
            at(spaces, true),
            "https://nyc3.digitaloceanspaces.com/|/fixture-bucket",
        ),
        (
            at("http://127.0.0.1:9000", false),
            "http://127.0.0.1:9000/|/fixture-bucket",
        ),
        (
            at("http://[::1]:9000", false),
            "http://[::1]:9000/|/fixture-bucket",
        ),
        (
            at("http://localhost:9000", false),
            "http://localhost:9000/|/fixture-bucket",
        ),
    ] {
        assert_eq!(found.as_deref(), Some(expected));
    }
    for endpoint in [
        "",
        "http://nyc3.digitaloceanspaces.com",
        "http://127.0.0.2:9000",
        "https://user@nyc3.digitaloceanspaces.com",
        "https://nyc3.digitaloceanspaces.com/other",
        "https://nyc3.digitaloceanspaces.com?x",
        "nyc3.digitaloceanspaces.com",
    ] {
        assert_eq!(at(endpoint, false), None, "{endpoint}");
    }
    let taken = |change: fn(&mut Settings<'static>)| {
        let mut settings = SETTINGS;
        change(&mut settings);
        Bucket::new(settings).is_some()
    };
    assert!(taken(|_| ()));
    assert!(!taken(|s| s.bucket = "ab"));
    assert!(!taken(|s| s.bucket = "dotted.bucket"));
    assert!(!taken(|s| s.bucket = "Upper-case"));
    assert!(!taken(|s| s.bucket = "-edge"));
    assert!(!taken(|s| s.bucket = "edge-"));
    assert!(!taken(|s| s.bucket = "bucket/other"));
    assert!(!taken(|s| s.region = ""));
    assert!(!taken(|s| s.region = "example.test/"));
    assert!(!taken(|s| s.access_key_id = ""));
    assert!(!taken(|s| s.access_key_id = "a key"));
    assert!(!taken(|s| s.secret_access_key = ""));
    assert!(!taken(|s| s.secret_access_key = "a\nb"));
}

#[test]
fn a_document_is_understood_whole_or_not_at_all() {
    let text = "<?xml version='1.0'?>\r\n<a:B x=\"1>2\" y = '&lt;'>\n <Key>a&amp;b&#x2F;&#99;</Key><Empty /><Key>two</Key></a:B>\n";
    let root = parse(text).unwrap();
    assert_eq!((root.name.as_str(), root.children.len()), ("a:B", 3));
    assert_eq!(root.children[0].text, "a&b/c");
    assert_eq!(root.only("Key"), None);
    assert_eq!(root.only("Empty"), Some(""));
    assert_eq!(root.only("Other"), None);
    assert_eq!(parse("<a><b><c/></b></a>").unwrap().only("b"), None);
    assert!(parse("<a><b><c><d><e/></d></c></b></a>").is_some());
    for wrong in [
        "",
        "text",
        "<a>",
        "<a></b>",
        "<a></a",
        "<a/><b/>",
        "<a/>text",
        "<a><b></a></b>",
        "<a x></a>",
        "<a x=1></a>",
        "<a x=\"1\"y=\"2\"></a>",
        "<a x=\"<\"></a>",
        "<1a/>",
        "< a/>",
        "<a>&other;</a>",
        "<a>&amp</a>",
        "<a>&#0;</a>",
        "<a>&#+65;</a>",
        "<a>&#xD800;</a>",
        "<a><!-- b --></a>",
        "<a><![CDATA[b]]></a>",
        "<a><?b c?></a>",
        "<!DOCTYPE a><a/>",
        "<?xml version='1.0'<a/>",
        "<a><b><c><d><e><f/></e></d></c></b></a>",
    ] {
        assert_eq!(parse(wrong), None, "{wrong}");
    }
}

#[test]
fn the_limits_and_the_codes_are_the_incumbent_s() {
    let store = include_str!("../../private-object-store.ts");
    for line in [
        "const MAX_KEY_BYTES = 1024;",
        "export const MAX_PRIVATE_DELETE_KEYS = 1000;",
        "Delete: { Objects: keys.map((key) => ({ Key: key })), Quiet: false },",
        "if (outcome === undefined || duplicates.length > 0) {",
        "return outcome.code === \"NoSuchKey\"",
        "if (status === 403 || name === \"AccessDenied\") {",
        "if (status === 429 || status === 503 || name === \"SlowDown\" || name === \"ServiceUnavailable\") {",
    ] {
        assert!(store.contains(line), "{line}");
    }
    for fault in [
        Fault::Deadline,
        Fault::Transport,
        Fault::Denied,
        Fault::Throttled,
        Fault::Provider,
        Fault::Invalid,
    ] {
        let code = format!("  | \"{}\"", fault.code());
        assert!(store.contains(&code), "{code}");
    }
}

#[test]
fn an_address_is_the_one_the_incumbent_writes() {
    for (base, key, at) in [
        (
            "https://a.example",
            "b/c-1.webp",
            "https://a.example/b/c-1.webp",
        ),
        ("https://a.example/d//", "b", "https://a.example/d/b"),
        (
            "https://a.example",
            "(b)!~*'_/",
            "https://a.example/(b)!~*'_/",
        ),
        (
            "https://a.example",
            "b c/\u{e9}?#%+",
            "https://a.example/b%20c/%C3%A9%3F%23%25%2B",
        ),
    ] {
        assert_eq!(address(base, key), at);
    }
    let incumbent = include_str!("../../index.ts");
    for line in [
        "while (baseEnd > 0 && publicBaseUrl[baseEnd - 1] === \"/\") {",
        ".map((segment) => encodeURIComponent(segment))",
        "return `${base}/${encodedKey}`;",
    ] {
        assert!(incumbent.contains(line), "{line}");
    }
}
