use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::lexical::{
    FacetKind, FacetValue, FacetValueRead, FacetValueRow, LexicalRequest, SearchTerms,
    compile_facet_values,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Input {
    request: LexicalRequest,
    terms: Option<SearchTerms>,
    kind: FacetKind,
    id: String,
    rows: Vec<FacetValueRow>,
}

#[derive(Serialize)]
struct Output {
    read: FacetValueRead,
    values: Vec<FacetValue>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let output = inputs
        .into_iter()
        .map(|input| {
            let read =
                compile_facet_values(&input.request, input.terms.as_ref(), input.kind, &input.id)?;
            let values = read.values(input.rows);
            Ok::<_, chase_sets_discovery_search_paging::lexical::PlanError>(Output { read, values })
        })
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &output)?;
    Ok(())
}
