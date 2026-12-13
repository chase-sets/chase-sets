//! Fixture process for the reviewed maintenance reads. It has no database or provider client.

#[path = "support/fixture_transport.rs"]
mod fixture_transport;

use std::{
    cell::RefCell,
    io::{self, BufRead, Write},
    process::ExitCode,
};

use chase_sets_discovery_google_shopping_feed_rows::maintenance_preview::{
    MaintenanceProjection, MaintenanceReader, MaintenanceRequest, read_maintenance_preview,
};
use fixture_transport::{MAX_REQUEST_BYTES, MAX_ROWS_BYTES, Transport, finish};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    mode: Option<String>,
    limit: Option<f64>,
    refresh_window_days: Option<f64>,
    now_ms: i64,
}

struct Reader<'a, R, W>(&'a RefCell<Transport<R, W>>);

impl<R: BufRead, W: Write> Reader<'_, R, W> {
    fn read(
        &self,
        statement: &str,
        sql: &'static str,
        params: Value,
    ) -> io::Result<Vec<MaintenanceProjection>> {
        let mut transport = self.0.borrow_mut();
        transport.send(json!({
            "kind": "query",
            "statement": statement,
            "sql": sql,
            "params": params,
        }))?;
        transport.receive(MAX_ROWS_BYTES)
    }
}

impl<R: BufRead, W: Write> MaintenanceReader for Reader<'_, R, W> {
    type Error = io::Error;

    async fn cleanup(
        &self,
        sql: &'static str,
        binds: [u16; 1],
    ) -> io::Result<Vec<MaintenanceProjection>> {
        self.read("cleanup", sql, json!(binds))
    }

    async fn refresh(
        &self,
        sql: &'static str,
        binds: (&str, u16),
    ) -> io::Result<Vec<MaintenanceProjection>> {
        self.read("refresh", sql, json!(binds))
    }
}

fn run<R: BufRead, W: Write>(input: R, output: W) -> io::Result<()> {
    let mut transport = Transport { input, output };
    let request: Request = transport.receive(MAX_REQUEST_BYTES)?;
    let transport = RefCell::new(transport);
    let body = finish(read_maintenance_preview(
        &Reader(&transport),
        MaintenanceRequest {
            mode: request.mode.as_deref(),
            limit: request.limit,
            refresh_window_days: request.refresh_window_days,
            now_ms: request.now_ms,
        },
    ))?;
    transport.borrow_mut().confirm(body)
}

fn main() -> ExitCode {
    if run(io::stdin().lock(), io::stdout().lock()).is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("maintenance preview parity fixture refused");
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_only_the_reads_expected_for_each_shared_case() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../api/maintenance-preview-fixture.json"
        ))
        .unwrap();
        for case in fixture["cases"].as_array().unwrap() {
            let mut request = case["request"].clone();
            request["nowMs"] = fixture["nowMs"].clone();
            let cleanup = json!([fixture["rows"][0]]);
            let refresh = json!([fixture["rows"][1]]);
            let binds = case["binds"].as_array().unwrap();
            let mut input = format!("{request}\n{cleanup}\n");
            if binds.len() == 2 {
                input.push_str(&format!("{refresh}\n"));
            }
            let mut output = Vec::new();
            assert!(run(format!("{input}null\n").as_bytes(), &mut output).is_err());
            assert_eq!(output.as_slice().lines().count(), binds.len());
            output.clear();
            input.push_str(&format!("{}\n", case["expected"]));
            run(input.as_bytes(), &mut output).unwrap();
            let frames: Vec<Value> = output
                .as_slice()
                .lines()
                .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
                .collect();
            assert_eq!(frames.len(), binds.len() + 1);
            assert_eq!(
                frames[0],
                json!({"kind":"query","statement":"cleanup","sql":include_str!("../src/maintenance_cleanup.sql"),"params":binds[0]})
            );
            if binds.len() == 2 {
                assert_eq!(
                    frames[1],
                    json!({"kind":"query","statement":"refresh","sql":include_str!("../src/maintenance_refresh.sql"),"params":binds[1]})
                );
            }
            assert_eq!(frames.last().unwrap(), &json!({"kind":"matched"}));
        }
    }
}
