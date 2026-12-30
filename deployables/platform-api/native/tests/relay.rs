//! The relay over real loopback sockets: what the TypeScript API receives, and what the caller gets.

mod wire;

use chase_sets_platform_api::{app, caller::caller, config::Config};
use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time::timeout,
};
use wire::{PATIENCE, exchange, nobody, parts};

/// A stand-in for the TypeScript API: it keeps each request as it came off the socket and answers
/// with the bytes it is given.
struct Upstream {
    address: SocketAddr,
    seen: Arc<Mutex<Vec<String>>>,
}

#[derive(Clone, Copy)]
enum Then {
    /// The same bytes to every request.
    Answer(&'static str),
    /// Reads the request, then closes without answering.
    HangUp,
    /// One event, then another only once told to, then waits for the caller to leave.
    Stream,
}

async fn read_message(socket: &mut TcpStream) -> Option<String> {
    let mut message = Vec::new();
    let mut piece = [0; 4096];
    let head = loop {
        if let Some(at) = message.windows(4).position(|window| window == b"\r\n\r\n") {
            break at + 4;
        }
        match socket.read(&mut piece).await {
            Ok(0) | Err(_) => return None,
            Ok(read) => message.extend_from_slice(&piece[..read]),
        }
    };
    let text = String::from_utf8_lossy(&message[..head]).to_ascii_lowercase();
    let length: Option<usize> = text
        .lines()
        .find_map(|line| line.strip_prefix("content-length: "))
        .map(|value| value.trim().parse().unwrap());
    let complete = |message: &[u8]| match length {
        Some(length) => message.len() >= head + length,
        None if text.contains("transfer-encoding: chunked") => message.ends_with(b"0\r\n\r\n"),
        None => true,
    };
    while !complete(&message) {
        match socket.read(&mut piece).await {
            Ok(0) | Err(_) => return None,
            Ok(read) => message.extend_from_slice(&piece[..read]),
        }
    }
    Some(String::from_utf8_lossy(&message).into_owned())
}

async fn upstream(
    then: Then,
) -> (
    Upstream,
    tokio::sync::mpsc::Receiver<&'static str>,
    tokio::sync::mpsc::Sender<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let (tell, told) = tokio::sync::mpsc::channel(8);
    let (go, mut going) = tokio::sync::mpsc::channel(8);
    let kept = seen.clone();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            while let Some(message) = read_message(&mut socket).await {
                kept.lock().unwrap().push(message);
                match then {
                    Then::Answer(bytes) => socket.write_all(bytes.as_bytes()).await.unwrap(),
                    Then::HangUp => break,
                    Then::Stream => {
                        let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ntransfer-encoding: chunked\r\n\r\n";
                        socket.write_all(head.as_bytes()).await.unwrap();
                        socket.write_all(b"d\r\ndata: first\n\n\r\n").await.unwrap();
                        going.recv().await.unwrap();
                        socket
                            .write_all(b"e\r\ndata: second\n\n\r\n")
                            .await
                            .unwrap();
                        // The caller's leaving reaches here as the end of this connection.
                        let mut rest = [0; 16];
                        assert_eq!(socket.read(&mut rest).await.unwrap_or(0), 0);
                        tell.send("left").await.unwrap();
                        break;
                    }
                }
            }
        }
    });
    (Upstream { address, seen }, told, go)
}

async fn host(upstream: SocketAddr) -> SocketAddr {
    let config = Config::from(
        |name| (name == "PLATFORM_API_UPSTREAM").then(|| format!("http://{upstream}")),
        &[],
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    address
}

#[tokio::test]
async fn a_relayed_request_and_its_answer_are_the_ones_sent() {
    let answer = "HTTP/1.1 403 Forbidden\r\nset-cookie: a=1; Path=/\r\nset-cookie: b=2; HttpOnly\r\ncontent-type: application/json; charset=UTF-8\r\nx-upstream: kept\r\nkeep-alive: timeout=5\r\nconnection: keep-alive\r\ncontent-length: 13\r\n\r\n{\"error\":\"x\"}";
    let (upstream, _told, _go) = upstream(Then::Answer(answer)).await;
    let host = host(upstream.address).await;
    // A write another site sent, to a name this host was never told: none of Corten's stages may
    // answer it in the TypeScript API's place.
    let request = "POST /api/marketplace//items/%73et%2Fone/../x?q=%20a+b&token=%FF HTTP/1.1\r\nhost: chasesets.test\r\norigin: https://elsewhere.example\r\nsec-fetch-site: cross-site\r\nx-forwarded-for: 203.0.113.7\r\nx-forwarded-host: shop.test\r\ntraceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01\r\ncookie: chase_sets_session=abc\r\naccept-encoding: br\r\nconnection: close, x-per-hop\r\nx-per-hop: 1\r\ncontent-length: 7\r\n\r\n{\"a\":1}";
    let (head, body) = {
        let answer = exchange(host, request).await;
        let (head, body) = parts(&answer);
        (head, body.to_owned())
    };
    assert_eq!(
        head,
        [
            "HTTP/1.1 403 Forbidden",
            "content-length: 13",
            "content-type: application/json; charset=UTF-8",
            "set-cookie: a=1; Path=/",
            "set-cookie: b=2; HttpOnly",
            "x-upstream: kept",
        ]
    );
    assert_eq!(body, "{\"error\":\"x\"}");

    let seen = upstream.seen.lock().unwrap().clone();
    let [seen] = seen.as_slice() else {
        panic!("one request, not {}", seen.len())
    };
    let (head, body) = parts(seen);
    assert_eq!(
        head,
        [
            "POST /api/marketplace//items/%73et%2Fone/../x?q=%20a+b&token=%FF HTTP/1.1",
            "accept-encoding: br",
            "content-length: 7",
            "cookie: chase_sets_session=abc",
            "host: chasesets.test",
            "origin: https://elsewhere.example",
            "sec-fetch-site: cross-site",
            "traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
            "x-forwarded-for: 203.0.113.7",
            "x-forwarded-host: shop.test",
        ]
    );
    assert_eq!(body, "{\"a\":1}");
}

#[tokio::test]
async fn answers_without_a_body_keep_their_headers() {
    for (method, answer, expected) in [
        (
            "HEAD",
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 512\r\n\r\n",
            vec![
                "HTTP/1.1 200 OK",
                "content-length: 512",
                "content-type: application/json",
            ],
        ),
        (
            "DELETE",
            "HTTP/1.1 204 No Content\r\nx-upstream: kept\r\n\r\n",
            vec!["HTTP/1.1 204 No Content", "x-upstream: kept"],
        ),
        (
            "GET",
            "HTTP/1.1 304 Not Modified\r\netag: \"v1\"\r\n\r\n",
            vec!["HTTP/1.1 304 Not Modified", "etag: \"v1\""],
        ),
        (
            "OPTIONS",
            "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n",
            vec!["HTTP/1.1 404 Not Found", "content-length: 0"],
        ),
    ] {
        let (upstream, _told, _go) = upstream(Then::Answer(answer)).await;
        let host = host(upstream.address).await;
        let given = exchange(
            host,
            &format!(
                "{method} /api/x HTTP/1.1\r\nhost: chasesets.test\r\nconnection: close\r\n\r\n"
            ),
        )
        .await;
        assert_eq!(
            parts(&given),
            (expected.into_iter().map(str::to_owned).collect(), ""),
            "{method}"
        );
    }
}

#[tokio::test]
async fn a_body_without_a_length_is_passed_on_as_it_comes() {
    let (upstream, _told, _go) = upstream(Then::Answer(
        "HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok",
    ))
    .await;
    let host = host(upstream.address).await;
    let request = "PUT /api/x HTTP/1.1\r\nhost: chasesets.test\r\nconnection: close\r\ntransfer-encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
    assert!(exchange(host, request).await.ends_with("\r\n\r\nok"));
    let seen = upstream.seen.lock().unwrap()[0].clone();
    let (head, body) = parts(&seen);
    assert!(
        head.contains(&"transfer-encoding: chunked".to_owned()),
        "{head:?}"
    );
    let sent: String = body.split("\r\n").skip(1).step_by(2).collect();
    assert_eq!(sent, "hello world");
}

#[tokio::test]
async fn a_stream_arrives_event_by_event_and_ends_upstream_when_the_caller_leaves() {
    let (upstream, mut told, go) = upstream(Then::Stream).await;
    let host = host(upstream.address).await;
    let mut socket = TcpStream::connect(host).await.unwrap();
    socket
        .write_all(b"GET /api/realtime/stream HTTP/1.1\r\nhost: chasesets.test\r\n\r\n")
        .await
        .unwrap();
    let mut given = String::new();
    let mut piece = [0; 1024];
    let mut until = async |given: &mut String, wanted: &str| {
        while !given.contains(wanted) {
            let read = timeout(PATIENCE, socket.read(&mut piece))
                .await
                .expect("the next event")
                .unwrap();
            assert_ne!(read, 0, "the stream ended");
            given.push_str(std::str::from_utf8(&piece[..read]).unwrap());
        }
    };
    until(&mut given, "data: first").await;
    assert!(given.contains("content-type: text/event-stream"));
    assert!(!given.contains("data: second"));
    go.send(()).await.unwrap();
    until(&mut given, "data: second").await;
    drop(socket);
    assert_eq!(
        timeout(PATIENCE, told.recv())
            .await
            .expect("the upstream hears of it"),
        Some("left")
    );
}

/// How much of an endless answer is on its way once its caller takes nothing.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn little_is_kept_for_a_caller_who_takes_nothing() {
    use chase_sets_platform_api::caller::bound;
    use std::{
        sync::atomic::{AtomicUsize, Ordering::Relaxed},
        time::Duration,
    };
    use tokio::{net::TcpSocket, time::sleep};

    // The two ends keep little themselves, so what is counted is what the host keeps.
    let own = TcpSocket::new_v4().unwrap();
    own.set_send_buffer_size(16 * 1024).unwrap();
    own.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let endless = own.listen(8).unwrap();
    let upstream = endless.local_addr().unwrap();
    let sent = Arc::new(AtomicUsize::new(0));
    let counted = sent.clone();
    tokio::spawn(async move {
        let (mut socket, _) = endless.accept().await.unwrap();
        read_message(&mut socket).await.unwrap();
        let head = "HTTP/1.1 200 OK\r\ncontent-length: 1000000000\r\n\r\n";
        socket.write_all(head.as_bytes()).await.unwrap();
        while let Ok(more) = socket.write(&[b'a'; 16 * 1024]).await {
            counted.fetch_add(more, Relaxed);
        }
    });

    let config = Config::from(
        |name| (name == "PLATFORM_API_UPSTREAM").then(|| format!("http://{upstream}")),
        &[],
    )
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    bound(&listener).unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(corten::serve_wrapped(vec![listener], caller, app(config)));
    let socket = TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(16 * 1024).unwrap();
    let mut socket = socket.connect(address).await.unwrap();
    // Several segments fit into what is kept, so neither side waits for the other's delayed receipt.
    let segment = socket2::SockRef::from(&socket).tcp_mss().unwrap();
    assert!(segment <= 4 * 1024, "{segment} bytes");
    let request = "GET /api/large HTTP/1.1\r\nhost: chasesets.test\r\n\r\n";
    socket.write_all(request.as_bytes()).await.unwrap();

    let stands = async {
        let mut before = 0;
        loop {
            sleep(Duration::from_millis(300)).await;
            let now = sent.load(Relaxed);
            if now > 0 && now == before {
                return now;
            }
            before = now;
        }
    };
    let kept = timeout(PATIENCE, stands).await.expect("the answer stops");
    assert!(kept < 384 * 1024, "{kept} bytes");
}

#[tokio::test]
async fn long_answers_nobody_takes_leave_room_for_short_ones_and_writes() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream = listener.local_addr().unwrap();
    tokio::spawn(async move {
        loop {
            let (mut socket, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let asked = read_message(&mut socket).await.unwrap();
                let is_long = asked.contains("/long");
                let length = if is_long { 1_000_000_000 } else { 2 };
                let answer = format!("HTTP/1.1 200 OK\r\ncontent-length: {length}\r\n\r\nok");
                let _ = socket.write_all(answer.as_bytes()).await;
                while is_long && socket.write_all(&[b'a'; 16 * 1024]).await.is_ok() {}
            });
        }
    });
    let host = host(upstream).await;
    let begin = async |method: &str, path: &str| {
        let mut socket = TcpStream::connect(host).await.unwrap();
        let request = format!("{method} {path} HTTP/1.1\r\nhost: chasesets.test\r\n\r\n");
        socket.write_all(request.as_bytes()).await.unwrap();
        let mut start = [0; 12];
        let read = socket.read_exact(&mut start);
        timeout(PATIENCE, read).await.expect("an answer").unwrap();
        (socket, String::from_utf8(start.to_vec()).unwrap())
    };
    let mut held = Vec::new();
    for _ in 0..128 {
        let (socket, status) = begin("GET", "/api/long").await;
        assert_eq!(status, "HTTP/1.1 200");
        held.push(socket);
    }
    assert_eq!(begin("GET", "/api/long").await.1, "HTTP/1.1 503");
    assert_eq!(begin("GET", "/api/short").await.1, "HTTP/1.1 200");
    assert_eq!(begin("POST", "/api/long").await.1, "HTTP/1.1 200");

    drop(held);
    let again = async {
        while begin("GET", "/api/long").await.1 != "HTTP/1.1 200" {
            tokio::task::yield_now().await;
        }
    };
    timeout(PATIENCE, again).await.expect("a place");
}

#[tokio::test]
async fn a_written_request_is_never_repeated() {
    let (upstream, _told, _go) = upstream(Then::HangUp).await;
    let host = host(upstream.address).await;
    for method in ["POST", "GET"] {
        let answer = exchange(
            host,
            &format!("{method} /api/payments HTTP/1.1\r\nhost: chasesets.test\r\nconnection: close\r\ncontent-length: 2\r\n\r\n{{}}"),
        )
        .await;
        let (head, body) = parts(&answer);
        assert_eq!(head[0], "HTTP/1.1 502 Bad Gateway");
        assert!(
            head.contains(&"cache-control: no-store".to_owned()),
            "{head:?}"
        );
        assert_eq!(
            body,
            r#"{"error":{"code":"upstream_unavailable","message":"The service is temporarily unavailable. Please try again."}}"#
        );
    }
    assert_eq!(upstream.seen.lock().unwrap().len(), 2, "one request each");
}

#[tokio::test]
async fn an_upstream_that_is_down_is_a_502_and_not_this_hosts_failing_health() {
    let host = host(nobody().await).await;
    let get =
        |path: &str| format!("GET {path} HTTP/1.1\r\nhost: {host}\r\nconnection: close\r\n\r\n");
    assert!(
        exchange(host, &get("/api/health/live"))
            .await
            .starts_with("HTTP/1.1 502 ")
    );
    assert!(
        exchange(host, &get("/native-host/live"))
            .await
            .starts_with("HTTP/1.1 200 ")
    );
    assert!(
        exchange(host, &get("/native-host/ready"))
            .await
            .starts_with("HTTP/1.1 200 ")
    );
    // These ask about the TypeScript API, by names this host does not know too.
    for path in ["/health", "/health/live", "/health/ready"] {
        let named = get(path).replace(&host.to_string(), "admin.chasesets.test");
        for asked in [get(path), named] {
            let answer = exchange(host, &asked).await;
            assert!(answer.starts_with("HTTP/1.1 502 "), "{asked}: {answer}");
        }
    }
}
