use chase_sets_discovery_listing_detail::{
    PublicListing, listing_detail_query, listing_detail_response,
};
use serde_json::json;
use std::io;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let input = io::stdin().lock();
    let output = io::stdout().lock();
    match std::env::args().nth(1).as_deref() {
        Some("query") => {
            let reference: String = serde_json::from_reader(input)?;
            let (sql, params) = listing_detail_query(&reference);
            serde_json::to_writer(output, &json!({"sql": sql, "params": params}))?;
        }
        Some("response") => {
            let mut rows: Vec<PublicListing> = serde_json::from_reader(input)?;
            if rows.len() > 1 {
                return Err("expected at most one listing".into());
            }
            serde_json::to_writer(output, &listing_detail_response(rows.pop())?)?;
        }
        _ => return Err("expected query or response".into()),
    }
    Ok(())
}
