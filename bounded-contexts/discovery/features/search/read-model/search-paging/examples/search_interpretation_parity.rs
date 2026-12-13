use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::{
    DimensionFilter,
    lexical::interpretation::{PreparedWord, Vocabulary, interpret},
};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    words: Vec<PreparedWord>,
    vocabulary: Vocabulary,
    language: Option<String>,
    #[serde(default)]
    dimension_filters: Vec<DimensionFilter>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let outputs: Vec<_> = inputs
        .iter()
        .map(|input| {
            interpret(
                &input.words,
                &input.vocabulary,
                input.language.as_deref(),
                &input.dimension_filters,
            )
        })
        .collect();
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &outputs)?;
    Ok(())
}
