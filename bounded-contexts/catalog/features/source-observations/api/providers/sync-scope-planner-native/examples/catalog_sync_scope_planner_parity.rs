//! Plans what it is given on its input: `{profiles: [{unit, record}], asked: [{scope, mappings}]}`.
//! It prints one line for each plan. `sync-scope-planner-native-parity.test.ts` compares them.
use std::io::Read;

use chase_sets_catalog_sync_scope_planner::mapping::Mapping;
use chase_sets_catalog_sync_scope_planner::profile::Profile;
use chase_sets_catalog_sync_scope_planner::{Unplanned, plan};
use serde::Deserialize;
use serde_json::{Value, json};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text)?;
    let given: Value = serde_json::from_str(&text)?;
    let profiles = given["profiles"].as_array().ok_or("no profiles")?;
    let profiles: Vec<_> = profiles
        .iter()
        .map(|profile| Profile {
            unit: profile["unit"].as_str().unwrap_or("").to_owned(),
            record: profile["record"].clone(),
        })
        .collect();
    for asked in given["asked"].as_array().ok_or("nothing asked")? {
        let mappings = Vec::<Mapping>::deserialize(&asked["mappings"])?;
        println!(
            "{}",
            match plan(&asked["scope"], &mappings, &profiles) {
                Ok(plan) => json!({ "plan": plan }),
                Err(Unplanned::Refused(words)) => json!({ "refused": words }),
                Err(Unplanned::Asks(unit)) => json!({ "asks": unit }),
            }
        );
    }
    Ok(())
}
