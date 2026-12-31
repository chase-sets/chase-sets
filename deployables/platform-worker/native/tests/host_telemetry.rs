//! The host's own log lines, against a collector on this machine. The host is started without
//! its settings, so it ends at once and says why.
use std::{
    io::{Read, Write},
    net::{TcpListener, TcpStream},
    process::{Command, Stdio},
    sync::mpsc::channel,
    thread,
    time::{Duration, Instant},
};

/// Runs the host with a collector at `endpoint`, if any. Whether it failed, and how long it took.
fn run(endpoint: Option<&str>) -> (Option<i32>, Duration) {
    let mut host = Command::new(env!("CARGO_BIN_EXE_discovery-projections"));
    host.env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // A Windows process opens no socket without it.
    if let Some(root) = std::env::var_os("SystemRoot") {
        host.env("SystemRoot", root);
    }
    if let Some(endpoint) = endpoint {
        host.env("OTEL_EXPORTER_OTLP_ENDPOINT", endpoint)
            .env(
                "OTEL_EXPORTER_OTLP_HEADERS",
                "authorization=for-the-collector",
            )
            .env("OTEL_SERVICE_NAME", "platform-worker-native")
            .env(
                "DISCOVERY_CATEGORY_CATALOG_URL",
                "postgresql://u:s3cret@db/x",
            );
    }
    let began = Instant::now();
    let code = host.status().unwrap().code();
    (code, began.elapsed())
}

/// One request, its head and its body, answered with an empty 200.
fn request(mut stream: TcpStream) -> (String, Vec<u8>) {
    let mut read = Vec::new();
    let mut part = [0; 4096];
    let (head, length) = loop {
        let n = stream.read(&mut part).unwrap();
        assert!(n > 0, "the request ended early");
        read.extend_from_slice(&part[..n]);
        if let Some(end) = read.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&read[..end]).to_lowercase();
            let length = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length: "))
                .map_or(0, |length| length.parse::<usize>().unwrap());
            read.drain(..end + 4);
            break (head, length);
        }
    };
    while read.len() < length {
        let n = stream.read(&mut part).unwrap();
        assert!(n > 0, "the body ended early");
        read.extend_from_slice(&part[..n]);
    }
    stream
        .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
        .unwrap();
    (head, read)
}

fn holds(body: &[u8], text: &str) -> bool {
    body.windows(text.len()).any(|part| part == text.as_bytes())
}

#[test]
fn a_host_that_cannot_go_on_says_where_it_stopped() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let (sent, requests) = channel();
    thread::spawn(move || {
        for stream in listener.incoming() {
            if sent.send(request(stream.unwrap())).is_err() {
                return;
            }
        }
    });
    let (code, _) = run(Some(&endpoint));
    assert_eq!(code, Some(1));
    let logs: Vec<_> = requests
        .try_iter()
        .filter(|(head, _)| head.starts_with("post /v1/logs "))
        .collect();
    assert_eq!(logs.len(), 1);
    let (head, body) = &logs[0];
    assert!(head.contains("authorization: for-the-collector"));
    for said in [
        "platform-worker-native",
        "native-host.failed",
        "configuration",
    ] {
        assert!(holds(body, said), "{said}");
    }
    assert!(!holds(body, "s3cret"));
}

#[test]
fn a_collector_that_never_answers_does_not_keep_the_host_from_ending() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    thread::spawn(move || listener.incoming().collect::<Vec<_>>());
    let (code, took) = run(Some(&endpoint));
    assert_eq!(code, Some(1));
    assert!(took < Duration::from_secs(8), "{took:?}");
}

#[test]
fn a_host_without_a_collector_says_nothing() {
    assert_eq!(run(None).0, Some(1));
}
