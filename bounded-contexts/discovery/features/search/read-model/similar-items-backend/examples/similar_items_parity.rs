//! Provider-free stdio fixture. The parent owns any disposable database reads.

use std::{
    future::Future,
    io::{self, BufRead, BufReader, Read, Write},
    pin::pin,
    process::ExitCode,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_similar_items::{ReadError, Request, Select, SimilarRead, read};
use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};

const MAX_RECORD_BYTES: u64 = 2 * 1024 * 1024;

fn invalid_fixture() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid similar-items fixture")
}

struct FixtureIo<R, W> {
    input: R,
    output: W,
}

impl<R: BufRead, W: Write> FixtureIo<R, W> {
    fn receive<T: DeserializeOwned>(&mut self) -> io::Result<T> {
        let mut line = Vec::new();
        self.input
            .by_ref()
            .take(MAX_RECORD_BYTES + 1)
            .read_until(b'\n', &mut line)?;
        if line.len() as u64 > MAX_RECORD_BYTES || line.last() != Some(&b'\n') {
            return Err(invalid_fixture());
        }
        serde_json::from_slice(&line).map_err(|_| invalid_fixture())
    }

    fn send(&mut self, value: &impl Serialize) -> io::Result<()> {
        // Check the complete frame before writing any part of it.
        let record = serde_json::to_vec(value).map_err(|_| invalid_fixture())?;
        if record.len() as u64 >= MAX_RECORD_BYTES {
            return Err(invalid_fixture());
        }
        self.output.write_all(&record)?;
        self.output.write_all(b"\n")?;
        self.output.flush()
    }
}

struct FixtureRead<'a, R, W>(&'a Mutex<FixtureIo<R, W>>);

impl<R: BufRead + Send, W: Write + Send> SimilarRead for FixtureRead<'_, R, W> {
    async fn rows(&self, statement: Select<'_>) -> Result<Vec<Value>, ReadError> {
        let mut pipe = self.0.lock().map_err(|_| ReadError::Invalid)?;
        pipe.send(&json!({
            "kind": "query",
            // The protocol fixture replays the mounted incumbent's base-table reads.
            "sql": match &statement {
                Select::Source(_) => include_str!("incumbent/source.sql"),
                Select::Semantic { .. } => include_str!("incumbent/semantic.sql"),
                Select::Category { .. } => include_str!("incumbent/category.sql"),
            },
            "params": statement.params(),
        }))
        .map_err(|_| ReadError::Invalid)?;
        let rows: Vec<Map<String, Value>> = pipe.receive().map_err(|_| ReadError::Invalid)?;
        Ok(rows.into_iter().map(Value::Object).collect())
    }
}

fn run<R: BufRead + Send, W: Write + Send>(input: R, output: W) -> io::Result<()> {
    let pipe = Mutex::new(FixtureIo { input, output });
    let request: Request = pipe.lock().map_err(|_| invalid_fixture())?.receive()?;
    // Match the candidate locale used by seller-overlay. This is not a
    // claim that its ICU data matches the deployed Node runtime.
    let collation = Collator::try_new(locale!("en-US").into(), CollatorOptions::default())
        .map_err(|_| invalid_fixture())?;
    let port = FixtureRead(&pipe);
    let mut future = pin!(read(&port, &request, |left, right| collation
        .compare(left, right),));
    // The pipe is synchronous; the future has no yielding I/O or external executor.
    let Poll::Ready(result) = future
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        return Err(invalid_fixture());
    };
    let response = result.map_err(|_| invalid_fixture())?;
    pipe.lock()
        .map_err(|_| invalid_fixture())?
        .send(&json!({"kind":"result","response":response}))
}

fn main() -> ExitCode {
    match run(BufReader::new(io::stdin()), io::stdout()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => {
            eprintln!("similar-items parity fixture refused");
            ExitCode::FAILURE
        }
    }
}
