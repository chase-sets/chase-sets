use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::lexical::{LexicalPlan, LexicalRequest, SearchTerms};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: LexicalRequest,
    terms: Option<SearchTerms>,
    protected_query: Option<String>,
    #[serde(default)]
    allow_facets: bool,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let plans = inputs
        .iter()
        .map(|input| {
            LexicalPlan::compile(
                &input.request,
                input.terms.as_ref(),
                input.protected_query.as_deref(),
                input.allow_facets,
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &plans)?;
    Ok(())
}
