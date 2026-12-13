use std::io::{self, BufReader};

use chase_sets_discovery_search_request::SearchRequest;

fn main() -> Result<(), serde_json::Error> {
    let raw: Vec<String> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let parsed: Vec<_> = raw
        .iter()
        .map(|query| SearchRequest::from_query(query))
        .collect();
    serde_json::to_writer(io::stdout().lock(), &parsed)
}
