use super::*;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

/// Answers one request with `reply`, and returns its head and its body.
async fn answer(listener: TcpListener, reply: String) -> (String, String) {
    let (mut stream, _) = listener.accept().await.unwrap();
    let mut request = Vec::new();
    let head = loop {
        assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        if let Some(end) = request.windows(4).position(|four| four == b"\r\n\r\n") {
            break end + 4;
        }
    };
    let text = String::from_utf8(request[..head].to_vec()).unwrap();
    let length: usize = header(&text, "content-length").unwrap().parse().unwrap();
    while request.len() < head + length {
        assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
    }
    // The client hangs up on a reply it refuses to read to its end.
    let _ = stream.write_all(reply.as_bytes()).await;
    let _ = stream.shutdown().await;
    (text, String::from_utf8(request[head..].to_vec()).unwrap())
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|line| {
        let (key, value) = line.split_once(": ")?;
        key.eq_ignore_ascii_case(name).then_some(value)
    })
}

async fn stand_in(settings: Settings) -> (Voyage, TcpListener) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let endpoint = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
    let voyage = Voyage::new(" fixture-key ", Some(&endpoint), settings).unwrap();
    (voyage, listener)
}

async fn asked(texts: &[&str], reply: String) -> (Result<Embeddings, Error>, String, String) {
    let (voyage, listener) = stand_in(Settings::default()).await;
    let (embeddings, (head, body)) = tokio::join!(voyage.documents(texts), answer(listener, reply));
    (embeddings, head, body)
}

fn reply(status: &str, headers: &str, body: &str) -> String {
    let length = body.len();
    format!(
        "HTTP/1.1 {status}\r\n{headers}Content-Length: {length}\r\nConnection: close\r\n\r\n{body}"
    )
}

/// A vector that points along one axis, as long as `length`.
fn along(axis: usize, length: f64) -> Vec<f64> {
    let mut vector = vec![0.0; DIMENSIONS];
    vector[axis] = length;
    vector
}

fn entry(index: Value, vector: &[f64]) -> Value {
    json!({ "object": "embedding", "index": index, "embedding": vector })
}

#[tokio::test]
async fn a_batch_is_asked_for_once_and_answered_in_its_own_order() {
    let mut slanted = along(0, 3.0);
    slanted[1] = -4.0;
    let answered = json!({
        "object": "list",
        "data": [entry(json!(1), &slanted), entry(json!(0), &along(7, 0.5))],
        "model": "voyage-4-lite",
        "usage": { "total_tokens": 17 },
    });
    let ok = reply("200 OK", "", &answered.to_string());
    let (embeddings, head, body) = asked(&["title: \"A\"\n\u{1f600}", "title: b/c"], ok).await;
    let mut unit = along(0, 0.6);
    unit[1] = -0.8;
    assert_eq!(
        embeddings,
        Ok(Embeddings {
            vectors: vec![along(7, 1.0), unit],
            tokens: 17,
        })
    );
    assert!(head.starts_with("POST /v1/embeddings HTTP/1.1\r\n"));
    assert_eq!(header(&head, "authorization"), Some("Bearer fixture-key"));
    assert_eq!(header(&head, "content-type"), Some("application/json"));
    assert_eq!(
        body,
        concat!(
            r#"{"input":["title: \"A\"\n"#,
            "\u{1f600}",
            r#"","title: b/c"],"model":"voyage-4-lite","input_type":"document","output_dimension":1024,"output_dtype":"float"}"#
        )
    );
}

/// Reads one request from a connection that may carry more, and answers it.
async fn answer_kept(stream: &mut TcpStream, body: &str) -> String {
    let mut request = Vec::new();
    loop {
        assert_ne!(stream.read_buf(&mut request).await.unwrap(), 0);
        let text = String::from_utf8_lossy(&request);
        let Some((head, sent)) = text.split_once("\r\n\r\n") else {
            continue;
        };
        let length: usize = header(head, "content-length").unwrap().parse().unwrap();
        if sent.len() == length {
            let sent = sent.to_owned();
            let length = body.len();
            let reply = format!("HTTP/1.1 200 OK\r\nContent-Length: {length}\r\n\r\n{body}");
            stream.write_all(reply.as_bytes()).await.unwrap();
            return sent;
        }
    }
}

#[tokio::test]
async fn what_is_searched_for_is_asked_as_a_query_over_one_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let here = format!("http://{}/v1/embeddings", listener.local_addr().unwrap());
    let voyage = Voyage::for_queries("fixture-key", Some(&here), "voyage-4-lite").unwrap();
    let answered = |axis| json!({ "data": [entry(json!(0), &along(axis, 2.0))] }).to_string();
    let serve = async {
        let (mut stream, _) = listener.accept().await.unwrap();
        let first = answer_kept(&mut stream, &answered(3)).await;
        (first, answer_kept(&mut stream, &answered(4)).await)
    };
    let ask = async { (voyage.query("mew \"ex\"").await, voyage.query("mew").await) };
    let ((first, second), told) = tokio::join!(serve, ask);
    assert_eq!(told, (Ok(along(3, 1.0)), Ok(along(4, 1.0))));
    let body = |text: &str| {
        let input = json!([text]);
        format!(
            r#"{{"input":{input},"model":"voyage-4-lite","input_type":"query","output_dimension":1024,"output_dtype":"float"}}"#
        )
    };
    assert_eq!((first, second), (body("mew \"ex\""), body("mew")));
}

#[test]
fn a_query_goes_to_voyage_or_to_this_machine() {
    let to = |stand_in| Voyage::for_queries("key", stand_in, "voyage-4-lite").is_some();
    assert!(to(None) && to(Some("http://127.0.0.1:1/v1")));
    for elsewhere in [
        "https://example.test/",
        "http://example.test/",
        "https://127.0.0.1/",
        "",
    ] {
        assert!(!to(Some(elsewhere)), "{elsewhere}");
    }
    assert!(Voyage::for_queries("key", None, "voyage 4").is_none());
    assert!(Voyage::for_queries(" ", None, "voyage-4-lite").is_none());
}

#[tokio::test]
async fn a_refusal_keeps_its_status_and_when_to_ask_again_and_nothing_else() {
    let quoted = r#"{"detail":"title: A"}"#;
    for (status, headers, after, passing) in [
        (
            "429 Too Many Requests",
            "Retry-After: 2\r\n",
            Some(2000),
            true,
        ),
        (
            "503 Service Unavailable",
            "Retry-After: 0.0004\r\n",
            Some(1),
            true,
        ),
        ("500 Internal Server Error", "", None, true),
        ("408 Request Timeout", "Retry-After: soon\r\n", None, true),
        ("401 Unauthorized", "Retry-After: 9\r\n", Some(9000), false),
        ("403 Forbidden", "", None, false),
        ("400 Bad Request", "", None, false),
        (
            "302 Found",
            "Location: http://127.0.0.1:1/\r\n",
            None,
            false,
        ),
    ] {
        let (refused, _, _) = asked(&["a"], reply(status, headers, quoted)).await;
        let error = Error::Refused {
            status: status[..3].parse().unwrap(),
            after: after.map(Duration::from_millis),
        };
        assert_eq!(refused, Err(error), "{status}");
        assert_eq!(error.passing(), passing, "{status}");
    }
}

#[tokio::test]
async fn a_reply_that_is_not_one_vector_for_each_text_is_no_answer() {
    let whole = || entry(json!(0), &along(0, 1.0));
    let without = |field: &str| {
        let mut entry = whole();
        entry.as_object_mut().unwrap().remove(field);
        entry
    };
    let with = |vector: Value| {
        let mut entry = whole();
        entry["embedding"] = vector;
        entry
    };
    let mut worded = json!(along(0, 1.0));
    worded[3] = json!("0");
    for body in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "data": {} }),
        json!({ "data": [] }),
        json!({ "data": [whole(), whole()] }),
        json!({ "data": [null] }),
        json!({ "data": [without("embedding")] }),
        json!({ "data": [with(json!(vec![1.0; DIMENSIONS - 1]))] }),
        json!({ "data": [with(json!(vec![1.0; DIMENSIONS + 1]))] }),
        json!({ "data": [with(worded)] }),
        json!({ "data": [with(json!(vec![0.0; DIMENSIONS]))] }),
        json!({ "data": [with(json!(vec![1e300; DIMENSIONS]))] }),
    ] {
        assert_eq!(read(&body, 1), None);
    }
    // Neither the place of a vector nor the tokens have to be named.
    let plain = json!({ "data": [without("index")], "usage": { "total_tokens": "9" } });
    assert_eq!(read(&plain, 1).map(|e| e.tokens), Some(0));

    let empty = json!({ "data": [] }).to_string();
    let (none, _, _) = asked(&["a"], reply("200 OK", "", &empty)).await;
    assert_eq!(none, Err(Error::Unreadable));
    let (garbled, _, _) = asked(&["a"], reply("200 OK", "", "<html>")).await;
    assert_eq!(garbled, Err(Error::Garbled));
    let long = " ".repeat(DIMENSIONS * NUMBER + REST + 1);
    let (long, _, _) = asked(&["a"], reply("200 OK", "", &long)).await;
    assert_eq!(long, Err(Error::Unreadable));
    let cut = "HTTP/1.1 200 OK\r\nContent-Length: 40\r\n\r\n{".to_owned();
    assert_eq!(asked(&["a"], cut).await.0, Err(Error::Unreachable));
    assert!(Error::Garbled.passing() && Error::Unreachable.passing());
    assert!(!Error::Unreadable.passing());
}

#[tokio::test]
async fn a_silent_voyage_is_left_after_its_time() {
    let (voyage, listener) = stand_in(Settings {
        timeout: Duration::from_millis(50),
        ..Settings::default()
    })
    .await;
    let hold = async {
        let held = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_millis(500)).await;
        drop(held);
    };
    let started = std::time::Instant::now();
    let silent = async {
        let silent = voyage.documents(&["a"]).await;
        (silent, started.elapsed())
    };
    let ((silent, waited), ()) = tokio::join!(silent, hold);
    assert_eq!(silent, Err(Error::Unreachable));
    assert!(waited >= Duration::from_millis(50) && waited < Duration::from_millis(450));
}

#[test]
fn waits_double_up_to_the_longest_unless_voyage_asked_for_more() {
    let settings = Settings::default();
    let waits = [1, 2, 3, 4, 5, 6, 40].map(|n| settings.wait(n, Error::Unreachable).as_millis());
    assert_eq!(waits, [500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
    let asked = |seconds| Error::Refused {
        status: 429,
        after: Some(Duration::from_secs(seconds)),
    };
    assert_eq!(settings.wait(3, asked(1)), Duration::from_secs(2));
    assert_eq!(settings.wait(3, asked(90)), Duration::from_secs(90));
}

#[test]
fn a_time_to_ask_again_is_seconds_or_a_date() {
    let after = |text: &str| {
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, text.parse().unwrap());
        retry_after(&headers)
    };
    assert_eq!(retry_after(&HeaderMap::new()), None);
    for none in ["", "Infinity", "NaN", "-1", "1 s", "tomorrow"] {
        assert_eq!(after(none), None, "{none}");
    }
    assert_eq!(after("1.0001"), Some(Duration::from_millis(1001)));
    assert_eq!(after("1e300"), Some(Duration::from_millis(u64::MAX)));
    assert_eq!(after("Wed, 21 Oct 2015 07:28:00 GMT"), Some(Duration::ZERO));
    let far = after("Fri, 01 Jan 2100 00:00:00 GMT").unwrap();
    assert!(far > Duration::from_secs(365 * 24 * 3600));
}

#[test]
fn a_key_goes_only_to_an_https_address_or_this_machine() {
    let to = |endpoint| Voyage::new("key", Some(endpoint), Settings::default()).is_some();
    assert!(to(LIVE));
    for here in [
        "http://localhost:1/v1",
        "http://127.0.0.1:1",
        "http://[::1]:1",
    ] {
        assert!(to(here), "{here}");
    }
    for wrong in [
        "",
        "api.voyageai.com/v1/embeddings",
        "http://api.voyageai.com/v1/embeddings",
        "http://localhost.example.test/",
        "https://user@api.voyageai.com/",
        "https://:word@api.voyageai.com/",
        "https://api.voyageai.com/?a=b",
        "https://api.voyageai.com/#a",
        "file:///etc/hosts",
    ] {
        assert!(!to(wrong), "{wrong}");
    }
    for key in ["", " ", "a key", "key\u{7f}", "k\u{e9}y"] {
        assert!(
            Voyage::new(key, None, Settings::default()).is_none(),
            "{key:?}"
        );
    }
}

#[test]
fn settings_no_pass_could_honour_are_refused() {
    let valid = |change: fn(&mut Settings)| {
        let mut settings = Settings::default();
        change(&mut settings);
        settings.valid()
    };
    assert!(valid(|_| {}));
    assert!(valid(|s| s.timeout = LONGEST_REQUEST));
    let wrong: [fn(&mut Settings); 10] = [
        |s| s.model = String::new(),
        |s| s.model = "a model".into(),
        |s| s.model = "m".repeat(97),
        |s| s.batch = 0,
        |s| s.batch = LARGEST_BATCH + 1,
        |s| s.timeout = Duration::ZERO,
        |s| s.timeout = LONGEST_REQUEST + Duration::from_millis(1),
        |s| s.attempts = 0,
        |s| s.backoff = Duration::ZERO,
        |s| s.longest_backoff = Duration::ZERO,
    ];
    for (at, wrong) in wrong.into_iter().enumerate() {
        assert!(!valid(wrong), "{at}");
    }
}

#[test]
fn the_incumbent_still_asks_this_way() {
    let incumbent = include_str!("../../voyage-embedding-provider.ts");
    for kept in [
        &format!("VOYAGE_EMBEDDINGS_ENDPOINT = \"{LIVE}\""),
        "DEFAULT_VOYAGE_EMBEDDING_MODEL = \"voyage-4-lite\"",
        "DEFAULT_VOYAGE_EMBEDDING_BATCH_SIZE = 128",
        "VOYAGE_EMBEDDING_DIMENSIONS = 1_024",
        "input.timeoutMs ?? 15_000",
        "input.maxAttempts ?? 4",
        "input.retryBackoffBaseMs ?? 500",
        "input.retryBackoffMaxMs ?? 10_000",
        "Math.min(input.retryBackoffMaxMs, input.retryBackoffBaseMs * 2 ** Math.max(0, attempt - 1))",
        "Math.max(exponential, typed.retryAfterMs ?? 0)",
        "retryable: response.status === 408 || response.status >= 500",
        "          input: input.texts,
          model: input.model,
          input_type: input.inputType,
          output_dimension: VOYAGE_EMBEDDING_DIMENSIONS,
          output_dtype: \"float\",
",
        "typeof index === \"number\" && Number.isInteger(index) ? index : responseIndex",
        ".sort((left, right) => left.index - right.index)",
        "vector.reduce((sum, value) => sum + value * value, 0)",
    ] {
        assert!(incumbent.contains(kept), "{kept}");
    }
}
