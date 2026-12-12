use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_request::{SearchReadInput, SearchRequest};
use serde_json::{Value, json};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let raw: Vec<String> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let observations = raw
        .iter()
        .map(|query| {
            let input = SearchReadInput::prepare(SearchRequest::from_query(query))?;
            Ok(json!({
                "cursorState": input.cursor_state,
                "fresh": input.fresh,
                "cursor": input.request.paging.cursor,
                "offset": input.request.paging.offset,
                "includeTotal": input.request.paging.include_total,
                "interpreted": input.interpreted,
            }))
        })
        .collect::<Result<Vec<Value>, Box<dyn std::error::Error>>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &observations)?;
    Ok(())
}
