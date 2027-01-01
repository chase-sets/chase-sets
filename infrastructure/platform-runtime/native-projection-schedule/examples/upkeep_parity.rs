//! Marked loopback fixture only. Looks after the projections' tables of a database that the opt-in spec
//! made: one line of JSON for each question and each answer.
use chase_sets_projection_schedule::postgres::{Address, upkeep::Upkeep};
use serde_json::{Value, json};
use std::io::Write;
use tokio::io::{AsyncBufReadExt, BufReader};

fn text<'a>(given: &'a Value, name: &str) -> &'a str {
    given[name].as_str().expect("a text")
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let asked: Value = serde_json::from_str(&line).expect("JSON");
        let role = text(&asked, "role");
        let upkeep = Upkeep::new(Address {
            url: text(&asked, "url"),
            database: "projection_upkeep_parity",
            role,
            schema: role,
        });
        let upkeep = upkeep.expect("a schema");
        let done = match asked["checkpoints"].as_array() {
            Some(keys) => {
                let keys: Vec<&str> = keys
                    .iter()
                    .map(|key| key.as_str().expect("a key"))
                    .collect();
                upkeep.compact(&keys).await
            }
            None => upkeep.forget().await,
        };
        let answer = json!({ "answer": done.is_ok() });
        let mut out = std::io::stdout().lock();
        writeln!(out, "{answer}").expect("stdout is open");
        out.flush().expect("stdout is open");
    }
}
