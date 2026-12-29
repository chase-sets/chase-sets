use std::io::{self, BufReader, BufWriter};

use chase_sets_discovery_search_paging::{
    bulk_cart::{Preview, PreviewPage, SchemaRow, plan_search},
    lexical::{
        LexicalRankTransport, LexicalRequest, LexicalRows, SearchTerms, Statement, VisibleRows,
        market_summary_statement,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    request: LexicalRequest,
    terms: Option<SearchTerms>,
    rows: Vec<Map<String, Value>>,
    count: Option<String>,
    schema_rows: Vec<SchemaRow>,
}

#[derive(Serialize)]
struct Output {
    list: Statement,
    count: Option<Statement>,
    summary: Option<Statement>,
    schema: Option<Statement>,
    preview: Preview,
}

fn compare(mut input: Input) -> Result<Output, Box<dyn std::error::Error>> {
    let plan = plan_search(
        &mut input.request,
        input.terms.as_ref(),
        LexicalRankTransport::Incumbent,
    )?;
    let visible = VisibleRows::new(&plan.page, input.rows)?;
    let summary = market_summary_statement(&input.request, visible.ids().to_vec());
    let LexicalRows { items, total, .. } =
        visible.assemble(input.count.as_deref(), Vec::new(), Vec::new())?;
    let items = items
        .into_iter()
        .map(|item| serde_json::from_value(Value::Object(item)))
        .collect::<Result<_, _>>()?;
    let page = PreviewPage::new(items, total);
    let schema = page.schema_statement();
    Ok(Output {
        list: plan.list,
        count: plan.count,
        summary,
        schema,
        preview: page.assemble(input.schema_rows, &input.request.paging.dimension_filters),
    })
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let inputs: Vec<Input> = serde_json::from_reader(BufReader::new(io::stdin().lock()))?;
    let results = inputs
        .into_iter()
        .map(compare)
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::to_writer(BufWriter::new(io::stdout().lock()), &results)?;
    Ok(())
}
