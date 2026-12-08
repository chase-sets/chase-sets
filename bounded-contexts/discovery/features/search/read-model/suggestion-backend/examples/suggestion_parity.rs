//! Test transport only. SQL goes to the DB-profile fixture over stdio, and its rows come back here.
use chase_sets_discovery_suggestions::{
    SERVED_SET_CODES, SUGGESTIONS, SuggestionRead, SuggestionRow, Vocabulary, get_suggestions,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use std::{
    error::Error,
    io::{self, Write},
};

type Failure = Box<dyn Error + Send + Sync>;

#[derive(Deserialize)]
struct Request {
    uri: String,
    vocabulary: Vocabulary,
}

#[derive(Deserialize)]
struct SetCodeRow {
    set_code: String,
}

struct StdioFixture {
    input: io::Stdin,
    output: io::Stdout,
}

impl StdioFixture {
    fn send(&mut self, value: impl Serialize) -> Result<(), Failure> {
        serde_json::to_writer(&mut self.output, &value)?;
        writeln!(self.output)?;
        self.output.flush()?;
        Ok(())
    }

    fn receive<T: DeserializeOwned>(&mut self) -> Result<T, Failure> {
        let mut line = String::new();
        self.input.read_line(&mut line)?;
        Ok(serde_json::from_str(&line)?)
    }

    fn query<T: DeserializeOwned>(
        &mut self,
        operation: &str,
        sql: &'static str,
        params: impl Serialize,
    ) -> Result<Vec<T>, Failure> {
        self.send(json!({"kind": "query", "operation": operation, "sql": sql, "params": params}))?;
        self.receive()
    }
}

impl SuggestionRead for StdioFixture {
    type Error = Failure;

    async fn served_set_codes(&mut self, candidates: &[String]) -> Result<Vec<String>, Failure> {
        let rows = self.query::<SetCodeRow>("set_codes", SERVED_SET_CODES, (candidates,))?;
        Ok(rows.into_iter().map(|row| row.set_code).collect())
    }

    async fn suggestions(
        &mut self,
        bindings: (&str, &str, &str, i64),
    ) -> Result<Vec<SuggestionRow>, Failure> {
        self.query("suggestions", SUGGESTIONS, bindings)
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Failure> {
    let mut fixture = StdioFixture {
        input: io::stdin(),
        output: io::stdout(),
    };
    let request: Request = fixture.receive()?;
    let answer = get_suggestions(&mut fixture, &request.uri.parse()?, || {
        std::future::ready(Ok(&request.vocabulary))
    })
    .await?;
    fixture.send(json!({"kind": "result", "value": answer}))
}
