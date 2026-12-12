//! Provider-free probe; its caller supplies only synthetic durable rows.
use std::{
    collections::BTreeMap,
    future::Future,
    io::{self, BufRead, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use catalog_source_observation_run_status::{
    linked_run::RunOwner,
    public_run::{
        ChildSnapshot, PUBLIC_RUN_SQL, PublicRunError, PublicRunQuery, PublicRunRead, PublicRunRow,
        project_public_run, read_public_run,
    },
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

#[derive(Deserialize)]
struct Case {
    #[serde(flatten)]
    request: Request,
    parent: Option<Value>,
    child: Option<InputChild>,
}

#[derive(Deserialize)]
struct InputChild {
    id: String,
    record: Value,
    lease_expired: bool,
}

fn project() -> Result<(), &'static str> {
    let case: Case =
        serde_json::from_reader(io::stdin().lock()).map_err(|_| "invalid fixture input")?;
    let Request {
        run_id,
        tenant,
        account,
        user,
    } = case.request;
    let owner = RunOwner::from_admitted_context(&tenant, &account, &user);
    let children = case
        .child
        .map(|child| {
            (
                child.id,
                ChildSnapshot {
                    record: child.record,
                    lease_expired: child.lease_expired,
                },
            )
        })
        .into_iter()
        .collect::<BTreeMap<_, _>>();
    let snapshot = project_public_run(&run_id, owner, case.parent.as_ref(), &children)
        .map_err(|_| "invalid snapshot")?;
    serde_json::to_writer(io::stdout().lock(), &snapshot).map_err(|_| "cannot write fixture output")
}

struct FixtureIo {
    input: io::BufReader<io::Stdin>,
    output: io::Stdout,
}

impl FixtureIo {
    fn read<T: serde::de::DeserializeOwned>(&mut self) -> Result<T, &'static str> {
        let mut line = String::new();
        (&mut self.input)
            .take(MAX_FRAME + 1)
            .read_line(&mut line)
            .map_err(|_| "cannot read frame")?;
        if line.len() as u64 > MAX_FRAME || !line.ends_with('\n') {
            return Err("invalid frame length");
        }
        serde_json::from_str(&line).map_err(|_| "invalid frame")
    }

    fn write(&mut self, value: Value) -> Result<(), &'static str> {
        serde_json::to_writer(&mut self.output, &value).map_err(|_| "cannot write frame")?;
        self.output
            .write_all(b"\n")
            .and_then(|()| self.output.flush())
            .map_err(|_| "cannot flush frame")
    }
}

impl PublicRunRead for FixtureIo {
    type Error = &'static str;

    async fn public_run(
        &mut self,
        query: PublicRunQuery<'_>,
    ) -> Result<Option<PublicRunRow>, Self::Error> {
        self.write(json!({ "sql": PUBLIC_RUN_SQL, "params": query.bindings() }))?;
        self.read()
    }
}

fn observe() -> Result<(), &'static str> {
    let mut io = FixtureIo {
        input: io::BufReader::new(io::stdin()),
        output: io::stdout(),
    };
    let Request {
        run_id,
        tenant,
        account,
        user,
    } = io.read()?;
    let owner = RunOwner::from_admitted_context(&tenant, &account, &user);
    let reply = {
        let future = read_public_run(&mut io, &run_id, owner);
        match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(Ok(reply)) => reply.unwrap_or(Value::Null),
            Poll::Ready(Err(PublicRunError::InvalidSnapshot)) => {
                json!({"error":"invalid-snapshot"})
            }
            _ => return Err("public run storage protocol refused"),
        }
    };
    io.write(reply)
}

fn main() -> Result<(), &'static str> {
    let mut args = std::env::args().skip(1);
    match (args.next().as_deref(), args.next()) {
        (None, None) => project(),
        (Some("--snapshot-query"), None) => observe(),
        _ => Err("unknown probe mode"),
    }
}
