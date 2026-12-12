//! Disposable fixture worker. The parent alone can execute the one admitted read.

#[path = "../../feed-rows-backend/examples/support/fixture_transport.rs"]
mod fixture_transport;

use std::{
    future::{Future, ready},
    io::{self, BufRead, BufReader, Write},
    process::ExitCode,
    sync::Mutex,
};

use chase_sets_discovery_shopping_job_status::{
    StatusEndpointError, StatusQuery, StatusReader, StatusRefusal, StatusRow, get_job_status,
};
use fixture_transport::{MAX_REQUEST_BYTES, MAX_ROWS_BYTES, Transport, finish, refused};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    job_id: String,
}

struct FixtureReader<R, W>(Mutex<Transport<R, W>>);

impl<R: BufRead + Send, W: Write + Send> FixtureReader<R, W> {
    fn read_rows(&self, query: StatusQuery<'_>) -> io::Result<Option<StatusRow>> {
        let (sql, params) = query.sql_and_params();
        let mut transport = self.0.lock().map_err(|_| refused())?;
        transport.send(
            json!({"kind": "query", "statement": "job-status", "sql": sql, "params": params}),
        )?;
        let mut rows: Vec<StatusRow> = transport.receive(MAX_ROWS_BYTES)?;
        if rows.len() > 1 {
            return Err(refused());
        }
        Ok(rows.pop())
    }
}

impl<R: BufRead + Send, W: Write + Send> StatusReader for FixtureReader<R, W> {
    type Error = io::Error;

    fn read(
        &self,
        query: StatusQuery<'_>,
    ) -> impl Future<Output = Result<Option<StatusRow>, Self::Error>> + Send {
        ready(self.read_rows(query))
    }
}

fn run<R: BufRead + Send, W: Write + Send>(input: R, output: W) -> io::Result<()> {
    let mut transport = Transport { input, output };
    let request: Request = transport.receive(MAX_REQUEST_BYTES)?;
    let reader = FixtureReader(Mutex::new(transport));
    let body = finish(async {
        match get_job_status(
            &reader,
            Some(&["google-shopping.manage"]),
            true,
            &request.job_id,
        )
        .await
        {
            Ok(job) => Ok(job),
            Err(StatusEndpointError::Refused(StatusRefusal::NotFound)) => Ok(json!({
                "error": {"code": StatusRefusal::NotFound.code(), "message": "Google Shopping sync job not found."}
            })),
            Err(e) => Err(e),
        }
    })?;
    reader.0.into_inner().map_err(|_| refused())?.confirm(body)
}

fn main() -> ExitCode {
    if run(BufReader::new(io::stdin()), io::stdout()).is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("job status parity fixture refused");
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn exchanges_the_fixed_job_read_and_preserves_missing_and_refused_results() {
        let fixture: Value = serde_json::from_str(include_str!(
            "../../../api/test-support/sync-job-status-fixture.json"
        ))
        .unwrap();
        let wire = &fixture["cases"][0];
        let row = json!({
            "job_id": wire["jobId"],
            "job_kind": wire["jobKind"],
            "status": wire["status"],
            "progress": wire["progress"],
            "result": wire["result"],
            "error_message": wire["errorMessage"],
            "created_at": wire["createdAt"],
            "started_at": wire["startedAt"],
            "completed_at": wire["completedAt"],
            "updated_at": wire["updatedAt"],
        });
        let missing =
            json!({"error":{"code":"not_found","message":"Google Shopping sync job not found."}});
        for (rows, expected) in [(json!([row]), wire.clone()), (json!([]), missing)] {
            let request = json!({"jobId": wire["jobId"]});
            let input = format!("{request}\n{rows}\n{expected}\n");
            let mut output = Vec::new();
            run(input.as_bytes(), &mut output).unwrap();
            let frames: Vec<Value> = String::from_utf8(output)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(frames.len(), 2);
            assert_eq!(
                frames[0],
                json!({"kind":"query","statement":"job-status","sql":include_str!("../src/status.sql"),"params":[wire["jobId"]]})
            );
            assert_eq!(frames[1], json!({"kind":"matched"}));
            let mut rejected = Vec::new();
            assert!(
                run(
                    format!("{request}\n{rows}\nnull\n").as_bytes(),
                    &mut rejected
                )
                .is_err()
            );
            assert_eq!(String::from_utf8(rejected).unwrap().lines().count(), 1);
        }

        let request = json!({"jobId": wire["jobId"]});
        let duplicates = json!([row, row]);
        let input = format!("{request}\n{duplicates}\n");
        let mut output = Vec::new();
        assert!(run(input.as_bytes(), &mut output).is_err());
        assert_eq!(String::from_utf8(output).unwrap().lines().count(), 1);
    }
}
