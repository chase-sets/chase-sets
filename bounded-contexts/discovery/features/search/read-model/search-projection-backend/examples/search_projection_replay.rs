//! Disposable replay only. No connection, credentials, transaction control or
//! raw result values on stdout. Each query receives its own fixture dictionary.
use chase_sets_discovery_search_projection::{
    CatalogTransportEvent,
    apply::{Cursor, Error, Outcome, Reply, Transaction, apply, rebuild::rebuild},
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Map, Value, json};
use std::io::{self, BufRead, Read, Write};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    event: Option<Value>,
    reset: Option<bool>,
    aliases: bool,
    slots: Vec<Vec<Value>>,
}

type Result<T> = std::result::Result<T, &'static str>;
fn read<T: DeserializeOwned>() -> Result<T> {
    let mut bytes = Vec::new();
    let limit = 8 * 1024 * 1024;
    io::stdin()
        .lock()
        .take(limit)
        .read_until(b'\n', &mut bytes)
        .map_err(|_| "input")?;
    if bytes.last() != Some(&b'\n') {
        return Err("input");
    }
    serde_json::from_slice(&bytes).map_err(|_| "input")
}

fn send(v: Value) -> Result<()> {
    let mut output = io::stdout().lock();
    serde_json::to_writer(&mut output, &v).map_err(|_| "output")?;
    output
        .write_all(b"\n")
        .and_then(|()| output.flush())
        .map_err(|_| "output")
}

struct Replay {
    slots: Vec<Vec<Value>>,
    next: usize,
    previous: Option<String>,
}

impl Transaction for Replay {
    type Error = &'static str;
    fn query(&mut self, sql: &'static str, binds: &[Value]) -> Result<Reply> {
        let dictionary = self.slots.get(self.next).ok_or("bind count")?;
        let indices = binds
            .iter()
            .map(|value| dictionary.iter().position(|v| v == value))
            .collect::<Option<Vec<_>>>()
            .ok_or("bind")?;
        self.next += 1;
        send(json!({"sql":sql,"slots":indices}))?;
        read().map_err(|_| "row")
    }
    fn load_cursor(&mut self) -> Result<Cursor> {
        send(json!({"load":true}))?;
        let cursor: Cursor = read().map_err(|_| "cursor")?;
        self.previous = cursor.cursor_id.clone();
        Ok(cursor)
    }
    fn save_cursor(&mut self, cursor: Cursor, refreshed: usize) -> Result<()> {
        let slot = if cursor.cursor_id == self.previous {
            None
        } else {
            let id = json!(cursor.cursor_id);
            Some(
                self.slots
                    .iter()
                    .take(self.next)
                    .position(|v| v.first() == Some(&id))
                    .ok_or("bind cursor")?,
            )
        };
        send(json!({"save":true,"slot":slot,"completed":cursor.completed,"refreshed":refreshed}))
    }
    fn now(&mut self) -> Result<String> {
        send(json!({"clock":true}))?;
        read().map_err(|_| "clock")
    }
}

fn main() -> Result<()> {
    let fields: Map<String, Value> = read()?;
    if fields.contains_key("event") == fields.contains_key("reset") {
        return Err("input");
    }
    let input: Input = serde_json::from_value(Value::Object(fields)).map_err(|_| "input")?;
    let mut replay = Replay {
        slots: input.slots,
        next: 0,
        previous: None,
    };
    let result = match (input.reset, input.event) {
        (Some(true), None) => rebuild(&mut replay, input.aliases).map(|()| Outcome::Complete),
        (None, Some(event)) => {
            let event = CatalogTransportEvent::try_from(event).map_err(|_| "decode")?;
            let plan = event.plan().map_err(|_| "decode")?;
            apply(&mut replay, &plan, input.aliases)
        }
        _ => return Err("input"),
    }
    .map_err(|e| match e {
        Error::Port(stage) => stage,
        Error::InvalidRow => "row",
        Error::InvalidNumber => "number",
        Error::Content(_) => "content",
        Error::Document(_) => "document",
    })?;
    if replay.next != replay.slots.len() {
        return Err("bind count");
    }
    send(json!({"done":true,"complete":result==Outcome::Complete}))
}
