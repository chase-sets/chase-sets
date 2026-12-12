use std::io::{self, BufRead, Write};

use chase_sets_discovery_category_list::{category_list_query, category_list_response};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Filters {
    status: Option<String>,
    parent_category_id: Option<String>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = io::stdin().lock().lines();
    let mut output = io::stdout().lock();
    let filters: Filters = serde_json::from_str(&input.next().ok_or("missing filters")??)?;
    let query = category_list_query(
        filters.status.as_deref(),
        filters.parent_category_id.as_deref(),
    );
    writeln!(
        output,
        "{}",
        json!({"kind": "query", "sql": query.statement, "params": query.bindings})
    )?;
    output.flush()?;
    let rows = serde_json::from_str(&input.next().ok_or("missing category rows")??)?;
    writeln!(
        output,
        "{}",
        json!({"kind": "result", "value": category_list_response(rows)})
    )?;
    output.flush()?;
    Ok(())
}
