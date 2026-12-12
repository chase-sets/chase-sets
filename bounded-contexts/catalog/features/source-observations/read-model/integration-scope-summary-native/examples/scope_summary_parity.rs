use catalog_integration_scope_summary::{
    IntegrationScopePage, IntegrationScopeQuery, IntegrationScopeRow, scope_list_read,
};
use serde::Deserialize;
use serde_json::json;
use std::io::{self, Read};

#[derive(Deserialize)]
struct Case {
    query: IntegrationScopeQuery,
    rows: Vec<IntegrationScopeRow>,
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input)?;
    let cases: Vec<Case> = serde_json::from_str(&input)?;
    let output = cases
        .into_iter()
        .map(|case| {
            json!({
                "statement": scope_list_read(&case.query),
                "body": IntegrationScopePage::from(case.rows),
            })
        })
        .collect::<Vec<_>>();
    serde_json::to_writer(io::stdout(), &output)?;
    Ok(())
}
