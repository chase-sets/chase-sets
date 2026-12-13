use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::{CursorRow, PagePlan, PagingRequest};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: PagingRequest,
    base_parameter_count: usize,
    allow_facets: bool,
    rows: Vec<CursorRow>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Output {
    plan: Option<PagePlan>,
    visible_count: usize,
    next_cursor: Option<String>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let outputs: Vec<_> = inputs
        .into_iter()
        .map(|input| {
            let plan = PagePlan::new(
                &input.request,
                input.base_parameter_count,
                input.allow_facets,
            )
            .ok();
            let visible_count = plan
                .as_ref()
                .map_or(0, |plan| plan.visible_count(input.rows.len()));
            let next_cursor = plan.as_ref().and_then(|plan| {
                input
                    .rows
                    .get(visible_count.checked_sub(1)?)
                    .and_then(|row| plan.next_cursor(input.rows.len(), row))
            });
            Output {
                plan,
                visible_count,
                next_cursor,
            }
        })
        .collect();
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &outputs)?;
    Ok(())
}
