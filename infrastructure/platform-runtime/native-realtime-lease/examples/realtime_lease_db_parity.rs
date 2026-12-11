//! Test-only stdio client. The disposable fixture owns the physical connection.

use std::{
    future::Future,
    io::{self, Write},
    num::NonZeroU32,
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_realtime_lease::realtime_stream_lease::{
    AcquireError, Command, CounterRow, Failure, LeaseSession, Limits, acquire,
    lifecycle::ControlPool,
    postgres::{Completion, Connection, LeasePool, Parameter, Pool, Ready},
};
use serde_json::{Value, json};

const KEY: &str = "anonymous:fixture";
const LIMITS: Limits = Limits {
    global: NonZeroU32::new(2).unwrap(),
    per_connection: NonZeroU32::new(1).unwrap(),
    ttl_ms: NonZeroU32::new(30_000).unwrap(),
};

fn send(value: Value) -> io::Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{value}")?;
    out.flush()
}

fn once<T>(future: impl Future<Output = T>) -> T {
    match pin!(future)
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("parity transport must complete in one poll"),
    }
}

struct Wire(Ready);

impl Connection for Wire {
    type Error = &'static str;

    fn ready(&self) -> Ready {
        self.0
    }

    async fn exchange(
        &mut self,
        command: &Command<'_>,
        binds: &[Parameter<'_>],
    ) -> Result<Completion, Self::Error> {
        let params: Vec<_> = binds
            .iter()
            .map(|value| match value {
                Parameter::Text(value) => json!(value.as_ref()),
                Parameter::TextArray(items) => json!(items),
            })
            .collect();
        self.0 = Ready::Unknown;
        send(json!({ "kind": "sql", "statement": command.sql(), "params": params }))
            .map_err(|_| "write fixture query")?;
        let mut line = String::new();
        io::stdin()
            .read_line(&mut line)
            .map_err(|_| "read fixture receipt")?;
        let value: Value = serde_json::from_str(&line).map_err(|_| "decode fixture receipt")?;
        self.0 = match value["ready"].as_str() {
            Some("I") => Ready::Idle,
            Some("T") => Ready::Transaction,
            Some("E") => Ready::FailedTransaction,
            _ => return Err("invalid server ready state"),
        };
        let tag = value["tag"]
            .as_str()
            .ok_or("missing server command tag")?
            .to_owned();
        let counters = value["rows"]
            .as_array()
            .ok_or("missing server rows")?
            .iter()
            .map(|row| {
                let counter_key = row["counter_key"]
                    .as_str()
                    .ok_or("missing counter key")?
                    .to_owned();
                let active_count = row["active_count"]
                    .as_i64()
                    .and_then(|n| i32::try_from(n).ok())
                    .ok_or("invalid counter count")?;
                Ok(CounterRow {
                    counter_key,
                    active_count,
                })
            })
            .collect::<Result<_, Self::Error>>()?;
        Ok(Completion { tag, counters })
    }
}

struct Single(Option<Wire>);

impl Pool for Single {
    type Connection = Wire;

    async fn checkout(&mut self) -> Result<Wire, &'static str> {
        self.0
            .take()
            .ok_or("fixture requires one physical connection")
    }
}

fn main() -> Result<(), &'static str> {
    let mut pool = LeasePool(Single(Some(Wire(Ready::Idle))));
    let mut session = once(pool.checkout())?;
    let run = std::env::args().nth(1).ok_or("missing fixture scenario")?;
    let first = once(acquire(&mut session, "rust-first".into(), KEY, LIMITS));
    let result = match run.as_str() {
        "rollback" => {
            if first
                != Err(AcquireError {
                    cause: Failure::UnexpectedReply,
                    rollback_failure: None,
                })
                || !session.drained()
            {
                return Err("commit rollback was not refused on a drained session");
            }
            json!({ "refused": true })
        }
        "parity" => {
            let first = first
                .map_err(|_| "first acquire failed")?
                .ok_or("first acquire denied")?;
            let denied = once(acquire(&mut session, "rust-second".into(), KEY, LIMITS))
                .map_err(|_| "contended acquire failed")?
                .is_none();
            let renewed = once(first.renew(&mut session)).map_err(|_| "renew failed")?;
            let active = first.active_connection_count;
            once(first.release(&mut session)).map_err(|_| "release failed")?;
            let second = once(acquire(&mut session, "rust-second".into(), KEY, LIMITS))
                .map_err(|_| "second acquire failed")?
                .ok_or("second acquire denied")?;
            let reopened = second.active_connection_count;
            once(second.release(&mut session)).map_err(|_| "second release failed")?;
            if !session.drained() {
                return Err("fixture did not finish idle");
            }
            json!({ "active": active, "denied": denied, "renewed": renewed, "reopened": reopened })
        }
        _ => return Err("unknown fixture scenario"),
    };
    send(json!({ "kind": "result", "value": result })).map_err(|_| "write fixture result")
}
