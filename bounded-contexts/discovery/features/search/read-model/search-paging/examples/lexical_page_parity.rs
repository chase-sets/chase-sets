use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::{
    PagePlan,
    lexical::{
        CategoryCount, LexicalRequest, LexicalRows, MarketSummaryRow, Statement, VisibleRows,
        market_summary_statement,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: LexicalRequest,
    rows: Vec<Map<String, Value>>,
    count: Option<String>,
    summaries: Vec<MarketSummaryRow>,
    load_market: bool,
    load_facets: bool,
    category_rows: Vec<CategoryCount>,
}

#[derive(Serialize)]
struct Output {
    summary: Option<Statement>,
    page: LexicalRows,
}

fn assemble(input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let plan = PagePlan::new(&input.request.paging, 0, input.load_facets)?;
    let visible = VisibleRows::new(&plan, input.rows)?;
    let summary = input
        .load_market
        .then(|| market_summary_statement(&input.request, visible.ids().to_vec()))
        .flatten();
    let summaries = if summary.is_some() {
        input.summaries
    } else {
        Vec::new()
    };
    Ok(Output {
        summary,
        page: visible.assemble(input.count.as_deref(), summaries, input.category_rows)?,
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let pages = inputs
        .into_iter()
        .map(assemble)
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &pages)?;
    Ok(())
}
