use std::{
    collections::HashMap,
    io::{self, BufReader, BufWriter},
};

use chase_sets_discovery_search_paging::lexical::{
    FacetGroup, FacetKind, FacetSummary, FacetValueRow, LexicalRequest, compile_facet_group_reads,
};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
struct Input {
    request: LexicalRequest,
    summaries: Vec<FacetSummary>,
    collation: HashMap<String, usize>,
    returned: Vec<GroupRows>,
}

#[derive(Deserialize)]
struct GroupRows {
    kind: FacetKind,
    id: String,
    rows: Vec<FacetValueRow>,
}

#[derive(Serialize)]
struct Output {
    reads: Vec<(FacetKind, String)>,
    facets: Vec<FacetGroup>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let outputs = inputs
        .into_iter()
        .map(|input| {
            let batch =
                compile_facet_group_reads(&input.request, None, &input.summaries, |a, b| {
                    input.collation[a].cmp(&input.collation[b])
                })?;
            let reads: Vec<_> = batch
                .reads()
                .iter()
                .map(|read| (read.summary.kind, read.summary.id.clone()))
                .collect();
            let mut returned: HashMap<_, _> = input
                .returned
                .into_iter()
                .map(|group| ((group.kind, group.id), group.rows))
                .collect();
            let rows = reads
                .iter()
                .map(|key| returned.remove(key).ok_or("missing fixture rows"))
                .collect::<Result<Vec<_>, _>>()?;
            let facets = batch.finish(rows)?;
            Ok::<_, Box<dyn std::error::Error>>(Output { reads, facets })
        })
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &outputs)?;
    Ok(())
}
