use chase_sets_discovery_sitemap::Request;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io;

#[derive(Deserialize)]
struct Input {
    request: Request,
    batches: Option<Vec<Vec<Value>>>,
    #[serde(default)]
    database_error: bool,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let input: Input = serde_json::from_reader(io::stdin().lock())?;
    let plan = input.request.plan();
    let output = if input.database_error {
        json!({"status":500,"contentType":"text/plain; charset=UTF-8","cacheControl":null,"body":"Internal Server Error"})
    } else if let Some(batches) = input.batches {
        plan.response(batches)?
    } else {
        serde_json::to_value(plan.statements())?
    };
    serde_json::to_writer(io::stdout().lock(), &output)?;
    Ok(())
}
