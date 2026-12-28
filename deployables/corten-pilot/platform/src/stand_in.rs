//! A stand-in for the platform API's event streams, for tests: it answers each connection in turn
//! and keeps what each asked.
use std::sync::{Arc, Mutex};

use corten::http::HeaderMap;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    sync::Semaphore,
};

use crate::api::{Caller, Platform};

/// What one connection is answered.
pub enum Answer {
    /// Too many streams (429).
    Busy,
    /// A stream: the first text at once, the second after [`StandIn::go_on`]. It then stays open.
    Events(&'static str, &'static str),
}

pub struct StandIn {
    platform: Platform,
    asked: Arc<Mutex<Vec<String>>>,
    more: Arc<Semaphore>,
}

impl StandIn {
    pub async fn new(answers: Vec<Answer>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let platform = Platform::new(&format!("http://{}", listener.local_addr().unwrap()));
        let (asked, more) = (Arc::new(Mutex::new(Vec::new())), Arc::new(Semaphore::new(0)));
        let (kept, wait) = (asked.clone(), more.clone());
        tokio::spawn(async move {
            // Dropped connections would end the streams.
            let mut open = Vec::new();
            for answer in answers {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(socket.read_u8().await.unwrap());
                }
                kept.lock().unwrap().push(String::from_utf8(head).unwrap());
                let Answer::Events(first, second) = answer else {
                    let busy = "HTTP/1.1 429 Too Many Requests\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
                    socket.write_all(busy.as_bytes()).await.unwrap();
                    continue;
                };
                let start = format!("HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n{first}");
                socket.write_all(start.as_bytes()).await.unwrap();
                drop(wait.acquire().await.unwrap());
                // The client may have left.
                let _ = socket.write_all(second.as_bytes()).await;
                open.push(socket);
            }
            std::future::pending::<()>().await;
        });
        StandIn { platform, asked, more }
    }

    pub fn caller(&self) -> Caller<'_> {
        self.platform.caller(&HeaderMap::new(), "http", None)
    }

    /// Sends the open stream's second text, and any later stream's.
    pub fn go_on(&self) {
        self.more.add_permits(1);
    }

    /// The request head of each connection so far.
    pub fn asked(&self) -> Vec<String> {
        self.asked.lock().unwrap().clone()
    }
}

/// Moves the clock past what a whole call may take, while a stream is open.
pub async fn past_a_calls_limit() {
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(20)).await;
    tokio::time::resume();
}
