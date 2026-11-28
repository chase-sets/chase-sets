//! Test transport only. SQL goes to the DB-profile fixture over stdio, and its rows come back here.
use chase_sets_discovery_suggestions::{
    SuggestionRead, SuggestionRow, Vocabulary, get_suggestions,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use std::{
    error::Error,
    io::{self, BufRead, Write},
};

type Failure = Box<dyn Error>;

#[derive(Deserialize)]
struct Request {
    uri: String,
    vocabulary: Vocabulary,
}

#[derive(Deserialize)]
struct SetCodeRow {
    set_code: String,
}

struct StdioFixture<'a> {
    input: io::StdinLock<'a>,
    output: io::StdoutLock<'a>,
}

impl StdioFixture<'_> {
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

impl SuggestionRead for StdioFixture<'_> {
    type Error = Failure;

    fn served_set_codes(
        &mut self,
        sql: &'static str,
        candidates: &[String],
    ) -> Result<Vec<String>, Failure> {
        let rows = self.query::<SetCodeRow>("set_codes", sql, (candidates,))?;
        Ok(rows.into_iter().map(|row| row.set_code).collect())
    }

    fn suggestions(
        &mut self,
        sql: &'static str,
        bindings: (&str, &str, &str, i64),
    ) -> Result<Vec<SuggestionRow>, Failure> {
        self.query("suggestions", sql, bindings)
    }
}

fn main() -> Result<(), Failure> {
    let mut fixture = StdioFixture {
        input: io::stdin().lock(),
        output: io::stdout().lock(),
    };
    let request: Request = fixture.receive()?;
    let answer = get_suggestions(&mut fixture, &request.uri.parse()?, &request.vocabulary)?;
    fixture.send(json!({"kind": "result", "value": answer}))
}
