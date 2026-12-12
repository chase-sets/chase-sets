use std::io::{self, BufRead, Write};

use chase_sets_discovery_category_list::CategoryListRow;
use chase_sets_discovery_category_list::detail::{category_detail_query, category_detail_response};
use serde_json::json;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = io::stdin().lock().lines();
    let mut output = io::stdout().lock();
    let reference: String = serde_json::from_str(&input.next().ok_or("missing reference")??)?;
    let (sql, params) = category_detail_query(&reference);
    writeln!(
        output,
        "{}",
        json!({"kind":"query", "sql":sql, "params":params})
    )?;
    output.flush()?;
    let mut rows: Vec<CategoryListRow> =
        serde_json::from_str(&input.next().ok_or("missing category rows")??)?;
    if rows.len() > 1 {
        return Err("expected at most one winning row".into());
    }
    let value = category_detail_response(rows.pop());
    writeln!(output, "{}", json!({"kind":"result", "value":value}))?;
    output.flush()?;
    Ok(())
}
