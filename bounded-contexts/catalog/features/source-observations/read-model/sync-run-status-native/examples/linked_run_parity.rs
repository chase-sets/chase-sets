//! Disposable parity probe. No database client or connection parameters.
//! The test harness may answer exactly one typed, fixed statement request.

use std::{
    future::Future,
    io::{self, BufRead, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_source_observation_run_status::linked_run::{
    LINKED_RUN_SQL, LinkedRunError, LinkedRunQuery, LinkedRunRead, LinkedRunRow, RunOwner,
    observe_linked_run,
};
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_FRAME: u64 = 128 * 1024;

#[derive(Deserialize)]
struct Request {
    run_id: String,
    tenant: String,
    account: String,
    user: String,
}

fn read_frame<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> Result<T, ()> {
    let mut line = String::new();
    input
        .take(MAX_FRAME + 1)
        .read_line(&mut line)
        .map_err(|_| ())?;
    if line.len() as u64 > MAX_FRAME || !line.ends_with('\n') {
        return Err(());
    }
    serde_json::from_str(&line).map_err(|_| ())
}

fn write_frame(output: &mut impl Write, value: Value) -> Result<(), ()> {
    serde_json::to_writer(&mut *output, &value).map_err(|_| ())?;
    output.write_all(b"\n").map_err(|_| ())?;
    output.flush().map_err(|_| ())
}

struct FixtureIo<I, O> {
    input: I,
    output: O,
}

impl<I: BufRead + Send, O: Write + Send> LinkedRunRead for FixtureIo<I, O> {
    type Error = ();

    async fn linked_run(&mut self, query: LinkedRunQuery<'_>) -> Result<Option<LinkedRunRow>, ()> {
        write_frame(
            &mut self.output,
            json!({ "sql": LINKED_RUN_SQL, "params": query.bindings() }),
        )?;
        read_frame(&mut self.input)
    }
}

fn proof() -> Result<(), ()> {
    let mut io = FixtureIo {
        input: io::BufReader::new(io::stdin()),
        output: io::stdout(),
    };
    let request: Request = read_frame(&mut io.input)?;
    let owner = RunOwner::from_admitted_context(&request.tenant, &request.account, &request.user);
    let response = {
        let future = observe_linked_run(&mut io, &request.run_id, owner);
        let Poll::Ready(result) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
            return Err(());
        };
        match result {
            Ok(None) => Value::Null,
            Ok(Some(run)) => json!({
                "runId": run.run_id,
                "status": format!("{:?}", run.status).to_ascii_lowercase(),
                "supportDiagnostic": run.support_diagnostic,
            }),
            Err(LinkedRunError::InvalidSnapshot) => json!({ "error": "invalid-snapshot" }),
            Err(_) => return Err(()),
        }
    };
    write_frame(&mut io.output, response)
}

fn main() -> Result<(), &'static str> {
    proof().map_err(|()| "linked-run parity protocol refused")
}
