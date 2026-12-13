use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::{
    PagePlan,
    lexical::{LexicalRequest, SearchTerms, compile_facet_summary},
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: LexicalRequest,
    terms: Option<SearchTerms>,
    allow_facets: bool,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let statements = inputs
        .iter()
        .map(|input| {
            let page = PagePlan::new(&input.request.paging, 0, input.allow_facets)?;
            Ok::<_, Box<dyn std::error::Error>>(compile_facet_summary(
                &input.request,
                input.terms.as_ref(),
                &page,
            )?)
        })
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &statements)?;
    Ok(())
}
