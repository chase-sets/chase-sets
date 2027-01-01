//! HTTP as it crosses a loopback socket.

use std::{net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpSocket, TcpStream},
    time::timeout,
};

pub const PATIENCE: Duration = Duration::from_secs(10);

/// Sends one request and reads until its connection closes.
pub async fn exchange(host: SocketAddr, request: &str) -> String {
    let mut socket = TcpStream::connect(host).await.unwrap();
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut answer = Vec::new();
    timeout(PATIENCE, socket.read_to_end(&mut answer))
        .await
        .expect("an answer")
        .unwrap();
    String::from_utf8(answer).unwrap()
}

/// A message's head, sorted, less what is about its connection, and its body.
pub fn parts(message: &str) -> (Vec<String>, &str) {
    let (head, body) = message.split_once("\r\n\r\n").unwrap();
    let mut lines: Vec<String> = head
        .lines()
        .map(|line| match line.split_once(": ") {
            Some((name, value)) => format!("{}: {value}", name.to_ascii_lowercase()),
            None => line.to_owned(),
        })
        .filter(|line| !line.starts_with("connection: ") && !line.starts_with("date: "))
        .collect();
    lines[1..].sort_unstable();
    (lines, body)
}

/// An address nothing listens on. Its port stays taken, so that no listener
/// made after it gets the same one and answers there.
pub fn nobody() -> SocketAddr {
    let socket = TcpSocket::new_v4().unwrap();
    socket.bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
    let address = socket.local_addr().unwrap();
    std::mem::forget(socket);
    address
}
