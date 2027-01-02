//! Marked loopback fixture only. Claims, renews and ends the operations of databases that the opt-in
//! spec made, one line of JSON for each question and each answer. No address, name of a database or
//! reason of a failure is printed.
use chase_sets_projection_schedule::{
    operations::{Failed, Limits, Operation, Store},
    postgres::{Address, operations::Operations},
};
use serde_json::{Value, json};
use std::{io::Write, time::Duration};
use tokio::io::{AsyncBufReadExt, BufReader};

const DATABASE: &str = "projection_operations_parity";
const OWNER: &str = "worker-a";

fn text<'a>(given: &'a Value, name: &str) -> &'a str {
    given[name].as_str().expect("a text")
}

fn flag(given: &Value, name: &str) -> bool {
    given[name].as_bool().expect("a yes or no")
}

fn ms(given: &Value, name: &str) -> Duration {
    Duration::from_millis(given[name].as_u64().expect("milliseconds"))
}

/// As the spec has it of the claim.
fn claimed(given: &Value) -> Operation {
    Operation {
        id: text(given, "id").into(),
        kind: String::new(),
        context: String::new(),
        projection: None,
        key: None,
        stream: None,
        token: given["token"].as_i64().expect("a token"),
        attempt: 0,
        progress: Value::Null,
    }
}

async fn answer(store: &Operations<'_>, asked: &Value) -> Value {
    let done = match text(asked, "do") {
        "claim" => {
            let claimed = store.claim().await.expect("an answer");
            return claimed.map_or(Value::Null, |operation| {
                let Operation {
                    id,
                    kind,
                    context,
                    projection,
                    key,
                    stream,
                    token,
                    attempt,
                    progress,
                } = operation;
                json!({
                    "id": id, "kind": kind, "context": context, "projection": projection, "key": key,
                    "stream": stream, "token": token, "attempt": attempt, "progress": progress,
                })
            });
        }
        "state" => {
            let state = store.state(text(asked, "id")).await.expect("an answer");
            return state.map_or(Value::Null, Value::String);
        }
        "keep" => store.keep(&claimed(asked), &asked["value"]).await,
        "end" => store.end(&claimed(asked), &asked["value"]).await,
        "fail" => {
            let failed = Failed {
                error: asked["value"].clone(),
                again: flag(asked, "again"),
                refund: flag(asked, "refund"),
            };
            store.fail(&claimed(asked), &failed).await
        }
        _ => panic!("an unknown question"),
    };
    done.expect("an answer").into()
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let given = lines.next_line().await.expect("stdin is open");
    let given: Value = serde_json::from_str(&given.expect("one line")).expect("JSON");
    let limits = Limits {
        claim: ms(&given["limits"], "claim"),
        first_wait: ms(&given["limits"], "firstWait"),
        longest_wait: ms(&given["limits"], "longestWait"),
        attempts: 5,
        // The store uses none of these.
        renew: Duration::ZERO,
        retry: Duration::ZERO,
        rebuild: Duration::ZERO,
        patience: Duration::ZERO,
    };
    let at = given["at"].as_object().expect("an address for each role");
    let stores: Vec<(&str, Operations<'_>)> = at
        .iter()
        .map(|(role, url)| {
            let address = Address {
                url: url.as_str().expect("an address"),
                database: DATABASE,
                role,
                schema: role,
            };
            (role.as_str(), Operations::new(address, OWNER, limits))
        })
        .collect();
    while let Ok(Some(line)) = lines.next_line().await {
        let asked: Value = serde_json::from_str(&line).expect("JSON");
        let role = text(&asked, "role");
        let store = stores.iter().find(|(name, _)| *name == role);
        let (_, store) = store.expect("a role it was given");
        let answer = json!({ "answer": answer(store, &asked).await });
        let mut out = std::io::stdout().lock();
        writeln!(out, "{answer}").expect("stdout is open");
        out.flush().expect("stdout is open");
    }
}
