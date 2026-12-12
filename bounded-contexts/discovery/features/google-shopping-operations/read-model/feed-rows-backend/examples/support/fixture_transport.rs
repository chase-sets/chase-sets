use std::{
    future::Future,
    io::{self, BufRead, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use serde::de::DeserializeOwned;
use serde_json::Value;

pub const MAX_REQUEST_BYTES: u64 = 16 * 1024;
pub const MAX_ROWS_BYTES: u64 = 8 * 1024 * 1024;

pub fn refused() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid Discovery Google Shopping parity fixture",
    )
}

pub struct Transport<R, W> {
    pub input: R,
    pub output: W,
}

impl<R: BufRead, W: Write> Transport<R, W> {
    pub fn receive<T: DeserializeOwned>(&mut self, cap: u64) -> io::Result<T> {
        let mut frame = Vec::new();
        self.input
            .by_ref()
            .take(cap + 1)
            .read_until(b'\n', &mut frame)?;
        if frame.last() != Some(&b'\n') || frame.len() as u64 > cap {
            return Err(refused());
        }
        serde_json::from_slice(&frame).map_err(|_| refused())
    }

    pub fn confirm(&mut self, body: Value) -> io::Result<()> {
        if body != self.receive::<Value>(MAX_ROWS_BYTES)? {
            return Err(refused());
        }
        self.send(serde_json::json!({"kind": "matched"}))
    }

    pub fn send(&mut self, frame: Value) -> io::Result<()> {
        serde_json::to_writer(&mut self.output, &frame).map_err(|_| refused())?;
        self.output.write_all(b"\n")?;
        self.output.flush()
    }
}

// Fixture stdin/stdout reads are synchronous; there is no runtime or network I/O.
pub fn finish<T, E>(future: impl Future<Output = Result<T, E>>) -> io::Result<T> {
    let mut future = pin!(future);
    let Poll::Ready(result) = future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        return Err(refused());
    };
    result.map_err(|_| refused())
}
