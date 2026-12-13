use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::lexical::{LexicalRequest, compile_structured_lookup};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let requests: Vec<LexicalRequest> =
        serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let plans = requests
        .iter()
        .map(compile_structured_lookup)
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &plans)?;
    Ok(())
}
