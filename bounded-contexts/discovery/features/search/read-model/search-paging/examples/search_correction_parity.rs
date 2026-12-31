use std::{
    collections::BTreeMap,
    future::{Future, ready},
    io::{self, BufReader, BufWriter},
    pin::pin,
    task::{Context, Poll, Waker},
};

use chase_sets_discovery_search_paging::lexical::{
    Statement,
    correction::{
        Budget, CorrectedQueries, PreparedToken, Terms, build_queries, lookup_statement,
        protected_query,
    },
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Input {
    attempts: Vec<Vec<PreparedToken>>,
    expansions: BTreeMap<String, String>,
    terms: BTreeMap<String, Terms>,
    rendered: BTreeMap<String, [String; 2]>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Outcome {
    protected_query: String,
    queries: Option<CorrectedQueries>,
}

#[derive(Serialize)]
struct Output {
    lookups: Vec<Statement>,
    attempts: Vec<Outcome>,
}

fn run(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let Input {
        attempts,
        expansions,
        mut terms,
        rendered,
    } = input;
    let mut budget = Budget::default();
    let mut lookups = Vec::new();
    let mut outcomes = Vec::new();
    for tokens in attempts {
        let queries = {
            let mut future = pin!(build_queries(
                &tokens,
                &expansions,
                &mut budget,
                |token: String| {
                    lookups.push(lookup_statement(&token));
                    let found = terms.remove(&token).unwrap_or_default();
                    ready(Ok::<_, std::convert::Infallible>(found))
                },
                |value, simple| rendered[value][usize::from(simple)].clone(),
            ));
            match future
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
            {
                Poll::Ready(value) => value?,
                Poll::Pending => return Err("synthetic term lookup unexpectedly suspended".into()),
            }
        };
        outcomes.push(Outcome {
            protected_query: protected_query(&tokens),
            queries,
        });
    }
    Ok(Output {
        lookups,
        attempts: outcomes,
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let results = inputs.into_iter().map(run).collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &results)?;
    Ok(())
}
