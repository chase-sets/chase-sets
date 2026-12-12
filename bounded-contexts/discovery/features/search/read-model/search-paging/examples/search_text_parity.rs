use std::{
    collections::BTreeMap,
    future::Future,
    io::{self, BufReader, BufWriter},
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_search_paging::{
    Binding,
    lexical::{
        Statement,
        text::{PreparedQuery, ServedSetCodes, TextPreparer, correction_expression, option_alias},
    },
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Deserialize)]
struct Input {
    search: String,
    served: Vec<String>,
    expansions: BTreeMap<String, String>,
    alias: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    read: Option<Value>,
    prepared: PreparedQuery,
    alias: Vec<String>,
    corrections: [String; 2],
}

struct Port {
    served: Vec<String>,
    seen: Mutex<Option<Value>>,
}

impl ServedSetCodes for Port {
    type Error = io::Error;

    async fn served_set_codes(&self, statement: &Statement) -> io::Result<Vec<String>> {
        let [Binding::TextArray(codes)] = statement.bindings() else {
            return Err(io::Error::other(
                "expected a single set-code candidate array",
            ));
        };
        assert!(!codes.is_empty());
        let mut seen = self.seen.lock().unwrap();
        assert!(seen.replace(serde_json::to_value(statement)?).is_none());
        Ok(self.served.clone())
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    match pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(output) => output,
        Poll::Pending => panic!("the fixture uses no I/O"),
    }
}

fn run(input: Input) -> io::Result<Output> {
    let port = Port {
        served: input.served,
        seen: Mutex::default(),
    };
    let prepared = ready(
        TextPreparer {
            port: &port,
            expansions: &input.expansions,
        }
        .prepare(&input.search),
    )?;
    Ok(Output {
        read: port.seen.into_inner().unwrap(),
        prepared,
        alias: option_alias(&input.alias),
        corrections: [
            correction_expression(&input.alias, false),
            correction_expression(&input.alias, true),
        ],
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let results = inputs.into_iter().map(run).collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &results)?;
    Ok(())
}
