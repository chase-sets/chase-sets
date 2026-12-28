//! Answers the pages of `economics-resolver-native-parity.test.ts`: one JSON
//! value a line in, one a line out, with numbers written as JavaScript writes
//! them.

use std::{
    error::Error,
    io::{self, BufRead, Write},
};

use chase_sets_pricing_economics_resolver::{Evidence, Request};
use chase_sets_projection_runner::js;
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct Page {
    at: String,
    requests: Vec<Request>,
    evidence: Evidence,
}

fn main() -> Result<(), Box<dyn Error>> {
    let mut out = io::stdout().lock();
    for line in io::stdin().lock().lines() {
        let page: Page = serde_json::from_str(&line?)?;
        let answers: Vec<_> = page
            .evidence
            .resolve(&page.at, &page.requests)
            .iter()
            .map(|answer| match answer {
                Ok(own) => json!({ "resolution": own.json(), "forGoal": own.for_goal() }),
                Err(refused) => json!({ "refused": refused.0 }),
            })
            .collect();
        writeln!(out, "{}", js::identity(&answers.into()))?;
    }
    Ok(())
}
