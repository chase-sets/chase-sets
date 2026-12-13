use std::{
    future::Future,
    io::{self, BufReader, BufWriter},
    pin::pin,
    sync::Mutex,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_search_paging::{
    CursorState,
    lexical::{
        LexicalRequest, MarketSummaryRow, Statement,
        semantic::{Eligibility, QueryEmbeddingPort, SemanticQueryPort, try_rescue_page},
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

type Item = Map<String, Value>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Page {
    items: Vec<Item>,
    facets: Value,
    #[serde(rename = "category_counts")]
    category_counts: Value,
    total: Option<f64>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: LexicalRequest,
    eligibility: Eligibility,
    lexical: Page,
    vector: Option<Vec<f64>>,
    candidates: Vec<Item>,
    summaries: Vec<MarketSummaryRow>,
    vector_read_fails: bool,
    summary_read_fails: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    embedding_attempted: bool,
    embedding_query: Option<String>,
    vector_read: Option<Value>,
    summary_read: Option<Value>,
    #[serde(flatten)]
    page: Page,
    retrieval_mode: &'static str,
    lexical_count: Option<f64>,
    cursor_state: CursorState,
}

#[derive(Default)]
struct Reads {
    embedding_query: Option<String>,
    vector_read: Option<Value>,
    summary_read: Option<Value>,
    summaries: Vec<MarketSummaryRow>,
}

struct Fixture {
    reads: Mutex<Reads>,
    vector: Option<Vec<f64>>,
    candidates: Vec<Item>,
    vector_read_fails: bool,
    summary_read_fails: bool,
}

impl QueryEmbeddingPort for Fixture {
    type Error = ();

    async fn query_embedding(&self, query: &str) -> Result<Vec<f64>, ()> {
        let mut reads = self.reads.lock().unwrap();
        assert!(reads.embedding_query.replace(query.into()).is_none());
        self.vector.clone().ok_or(())
    }
}

impl SemanticQueryPort for Fixture {
    type Error = ();

    async fn semantic_candidates(&self, statement: &Statement) -> Result<Vec<Item>, ()> {
        let mut reads = self.reads.lock().unwrap();
        assert!(reads.embedding_query.is_some());
        assert!(
            reads
                .vector_read
                .replace(serde_json::to_value(statement).unwrap())
                .is_none()
        );
        (!self.vector_read_fails)
            .then(|| self.candidates.clone())
            .ok_or(())
    }

    async fn market_summaries(&self, statement: &Statement) -> Result<Vec<MarketSummaryRow>, ()> {
        let mut reads = self.reads.lock().unwrap();
        assert!(reads.vector_read.is_some());
        assert!(
            reads
                .summary_read
                .replace(serde_json::to_value(statement).unwrap())
                .is_none()
        );
        (!self.summary_read_fails)
            .then(|| std::mem::take(&mut reads.summaries))
            .ok_or(())
    }
}

fn ready<T>(future: impl Future<Output = T>) -> T {
    let Poll::Ready(output) = pin!(future).poll(&mut Context::from_waker(Waker::noop())) else {
        panic!("the fixture ports perform no I/O");
    };
    output
}

fn run(mut input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let cursor_state = input.request.paging.cursor_state()?;
    if cursor_state != CursorState::Cursor {
        input.request.paging.cursor = None;
    }
    let fixture = Fixture {
        reads: Mutex::new(Reads {
            summaries: input.summaries,
            ..Reads::default()
        }),
        vector: input.vector,
        candidates: input.candidates,
        vector_read_fails: input.vector_read_fails,
        summary_read_fails: input.summary_read_fails,
    };
    let rescued = ready(try_rescue_page(
        &fixture,
        &fixture,
        &input.request,
        &input.eligibility,
        &mut input.lexical.items,
        &mut input.lexical.next_cursor,
    ));
    let Reads {
        embedding_query,
        vector_read,
        summary_read,
        ..
    } = fixture.reads.into_inner().unwrap();
    Ok(Output {
        embedding_attempted: embedding_query.is_some(),
        embedding_query,
        vector_read,
        summary_read,
        lexical_count: input.lexical.total,
        page: input.lexical,
        retrieval_mode: if rescued { "rescue" } else { "lexical" },
        cursor_state,
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let results = inputs.into_iter().map(run).collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &results)?;
    Ok(())
}
