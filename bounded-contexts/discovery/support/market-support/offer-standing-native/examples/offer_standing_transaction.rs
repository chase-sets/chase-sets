use std::{
    future::{Future, ready},
    io::{self, BufRead, BufReader, Read, Write},
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_offer_standing::{Effect, Event, StandingTransaction, project};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

// Test-only protocol. The parent retains the transaction and sends back rows;
// this executable has no connection string, database driver or executor.
struct Fixture {
    input: BufReader<io::Stdin>,
    output: io::Stdout,
}

impl Fixture {
    fn receive<T: DeserializeOwned>(&mut self) -> Result<T, ()> {
        const MAX_LINE: u64 = 64 * 1024;
        let mut bytes = Vec::new();
        let read = self
            .input
            .by_ref()
            .take(MAX_LINE + 1)
            .read_until(b'\n', &mut bytes)
            .map_err(|_| ())?;
        if read as u64 > MAX_LINE || bytes.last() != Some(&b'\n') {
            return Err(());
        }
        serde_json::from_slice(&bytes).map_err(|_| ())
    }

    fn send(&mut self, message: impl Serialize) -> Result<(), ()> {
        serde_json::to_writer(&mut self.output, &message).map_err(|_| ())?;
        self.output.write_all(b"\n").map_err(|_| ())?;
        self.output.flush().map_err(|_| ())
    }

    fn request<T: DeserializeOwned>(&mut self, message: Value) -> Result<T, ()> {
        self.send(message)?;
        self.receive()
    }
}

impl StandingTransaction for Fixture {
    type Error = ();

    fn update(
        &mut self,
        sql: &'static str,
        account: &str,
        away: bool,
        version: i32,
    ) -> impl Future<Output = Result<bool, ()>> + Send {
        ready(
            self.request(json!({"kind": "update", "sql": sql, "values": [account, away, version]})),
        )
    }

    fn submitted_after(
        &mut self,
        sql: &'static str,
        account: &str,
        cursor: &str,
    ) -> impl Future<Output = Result<Vec<String>, ()>> + Send {
        ready(self.request(json!({"kind": "submitted", "sql": sql, "values": [account, cursor]})))
    }

    fn load(
        &mut self,
        sql: &'static str,
        offer_id: &str,
    ) -> impl Future<Output = Result<Option<Value>, ()>> + Send {
        ready(self.request(json!({"kind": "load", "sql": sql, "values": [offer_id]})))
    }

    fn record(&mut self, effect: Effect<'_>) -> impl Future<Output = Result<(), ()>> + Send {
        ready(self.request(json!({"kind": "record", "effect": effect})))
    }
}

fn run() -> Result<(), ()> {
    let mut fixture = Fixture {
        input: BufReader::new(io::stdin()),
        output: io::stdout(),
    };
    let event: Event = fixture.receive()?;
    let outcome = pin!(project(&mut fixture, &event)).poll(&mut Context::from_waker(Waker::noop()));
    match outcome {
        Poll::Ready(Ok(())) => fixture.send(json!({"kind": "done"})),
        _ => Err(()),
    }
}

fn main() -> Result<(), &'static str> {
    run().map_err(|()| "Offer standing transaction fixture refused")
}
