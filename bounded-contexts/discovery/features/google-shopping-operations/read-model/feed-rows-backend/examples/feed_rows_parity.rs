//! Disposable fixture transport. Only the test parent can execute statements.

use std::{
    cell::RefCell,
    future::Future,
    io::{self, BufRead, Read, Write},
    pin::pin,
    process::ExitCode,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_google_shopping_feed_rows::{
    FeedFilter, FeedRowsPlan, PageParam,
    response::{
        FeedRowsCounts, FeedRowsProjection, FeedRowsReader, FeedRowsRequest, read_feed_rows,
    },
};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};

const MAX_REQUEST_BYTES: u64 = 16 * 1024;
const MAX_ROWS_BYTES: u64 = 8 * 1024 * 1024;

fn refused() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "invalid feed-row parity fixture",
    )
}

struct Transport<R, W> {
    input: R,
    output: W,
}

impl<R: BufRead, W: Write> Transport<R, W> {
    fn receive<T: DeserializeOwned>(&mut self, cap: u64) -> io::Result<T> {
        let mut frame = Vec::new();
        self.input
            .by_ref()
            .take(cap + 1)
            .read_until(b'\n', &mut frame)?;
        if frame.last() != Some(&b'\n') || frame.len() as u64 > cap {
            return Err(refused());
        }
        serde_json::from_slice(&frame).map_err(|_| refused())
    }

    fn send(&mut self, frame: Value) -> io::Result<()> {
        serde_json::to_writer(&mut self.output, &frame).map_err(|_| refused())?;
        self.output.write_all(b"\n")?;
        self.output.flush()
    }
}

struct Reader<'a, R, W>(&'a RefCell<Transport<R, W>>);

impl<R: BufRead, W: Write> FeedRowsReader for Reader<'_, R, W> {
    type Error = io::Error;

    async fn counts(&self, plan: &FeedRowsPlan<'_>) -> io::Result<Option<FeedRowsCounts>> {
        let (sql, params) = plan.summary();
        let mut transport = self.0.borrow_mut();
        transport
            .send(json!({"kind": "query", "statement": "summary", "sql": sql, "params": params}))?;
        let mut rows: Vec<FeedRowsCounts> = transport.receive(MAX_ROWS_BYTES)?;
        if rows.len() > 1 {
            return Err(refused());
        }
        Ok(rows.pop())
    }

    async fn page(&self, plan: &FeedRowsPlan<'_>) -> io::Result<Vec<FeedRowsProjection>> {
        let (sql, params) = plan.page();
        let params: Vec<Value> = params
            .iter()
            .map(|param| match param {
                PageParam::Cutoff(cutoff) => json!(cutoff),
                PageParam::LikePattern(pattern) => json!(pattern),
                PageParam::Limit(limit) => json!(limit),
            })
            .collect();
        let limit = params.last().and_then(Value::as_u64).ok_or_else(refused)?;
        let mut transport = self.0.borrow_mut();
        transport
            .send(json!({"kind": "query", "statement": "page", "sql": sql, "params": params}))?;
        let rows: Vec<FeedRowsProjection> = transport.receive(MAX_ROWS_BYTES)?;
        if rows.len() as u64 > limit {
            return Err(refused());
        }
        Ok(rows)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Request {
    filter: String,
    search: String,
    limit: Option<f64>,
    refresh_window_days: Option<f64>,
    now_ms: i64,
}

fn run<R: BufRead, W: Write>(input: R, output: W) -> io::Result<()> {
    let mut transport = Transport { input, output };
    let request: Request = transport.receive(MAX_REQUEST_BYTES)?;
    let transport = RefCell::new(transport);
    let reader = Reader(&transport);
    let mut result = pin!(read_feed_rows(
        &reader,
        FeedRowsRequest {
            filter: FeedFilter::from_wire(&request.filter),
            search: &request.search,
            limit: request.limit,
            refresh_window_days: request.refresh_window_days,
            now_ms: request.now_ms,
        },
    ));
    // The fixture's stdin/stdout reads are synchronous and never suspend.
    let Poll::Ready(body) = result
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        return Err(refused());
    };
    let mut transport = transport.borrow_mut();
    let expected: Value = transport.receive(MAX_ROWS_BYTES)?;
    if body.map_err(|_| refused())? != expected {
        return Err(refused());
    }
    transport.send(json!({"kind": "matched"}))
}

fn main() -> ExitCode {
    if run(io::stdin().lock(), io::stdout().lock()).is_ok() {
        ExitCode::SUCCESS
    } else {
        eprintln!("feed-row parity fixture refused");
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Value {
        serde_json::from_str(include_str!("../tests/feed-rows-wire-fixture.json")).unwrap()
    }

    fn frames(values: &[Value]) -> Vec<u8> {
        let mut input = Vec::new();
        for value in values {
            serde_json::to_writer(&mut input, value).unwrap();
            input.push(b'\n');
        }
        input
    }

    fn exchange(values: &[Value]) -> (io::Result<()>, Vec<Value>) {
        let mut output = Vec::new();
        let result = run(frames(values).as_slice(), &mut output);
        (
            result,
            output
                .as_slice()
                .lines()
                .map(|line| serde_json::from_str(&line.unwrap()).unwrap())
                .collect(),
        )
    }

    #[test]
    fn emits_fixed_summary_and_page_then_only_a_match_receipt() {
        let fixture = fixture();
        let (result, output) = exchange(&[
            fixture["request"].clone(),
            json!([fixture["summary"]]),
            json!([fixture["row"]]),
            fixture["expected"].clone(),
        ]);
        result.unwrap();
        let plan = chase_sets_discovery_google_shopping_feed_rows::feed_rows_plan(
            FeedFilter::Failed,
            "LST_%",
            Some(0.5),
            "2026-06-01T12:00:00.000Z",
        );
        assert_eq!(
            output,
            [
                json!({"kind": "query", "statement": "summary", "sql": plan.summary().0, "params": ["2026-06-01T12:00:00.000Z"]}),
                json!({"kind": "query", "statement": "page", "sql": plan.page().0, "params": [r"%lst\_\%%", 1]}),
                json!({"kind": "matched"}),
            ]
        );
    }

    #[test]
    fn refuses_a_different_expected_body_without_emitting_it() {
        let fixture = fixture();
        let (result, output) = exchange(&[
            fixture["request"].clone(),
            json!([fixture["summary"]]),
            json!([fixture["row"]]),
            json!({}),
        ]);
        assert!(result.is_err());
        assert_eq!(output.len(), 2);
    }

    #[test]
    fn refuses_duplicate_summary_and_oversized_or_invalid_pages() {
        let fixture = fixture();
        let (result, output) = exchange(&[
            fixture["request"].clone(),
            json!([fixture["summary"], fixture["summary"]]),
        ]);
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert_eq!(output.len(), 1);
        assert_eq!(output[0]["statement"], "summary");

        for page in [json!([{}]), json!([fixture["row"], fixture["row"]])] {
            let (result, output) = exchange(&[
                fixture["request"].clone(),
                json!([fixture["summary"]]),
                page,
            ]);
            assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
            assert_eq!(output.len(), 2);
            assert_eq!(output[1]["statement"], "page");
        }
    }

    #[test]
    fn refuses_unknown_input_unterminated_and_oversized_frames_without_a_query() {
        let mut request = fixture()["request"].clone();
        request["sql"] = json!("unexpected");
        let (result, output) = exchange(&[request]);
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert!(output.is_empty());

        let mut oversized = vec![b' '; MAX_REQUEST_BYTES as usize];
        oversized.push(b'\n');
        for input in [&b"{}"[..], oversized.as_slice()] {
            let mut output = Vec::new();
            assert_eq!(
                run(input, &mut output).unwrap_err().kind(),
                io::ErrorKind::InvalidData,
            );
            assert!(output.is_empty());
        }
    }
}
