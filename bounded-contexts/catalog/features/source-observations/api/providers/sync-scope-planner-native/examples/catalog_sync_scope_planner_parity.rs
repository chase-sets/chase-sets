//! Plans what it is given on its input:
//! `{profiles: [{unit, record}], asked: [{scope, mappings, counts, offerExtensionCards}]}`, with
//! `counts` by unit.
//! It prints one line for each plan, with the counts that it needs. `sync-scope-planner-native-parity.test.ts` compares them.
use std::io::Read;

use chase_sets_catalog_sync_scope_planner::mapping::Mapping;
use chase_sets_catalog_sync_scope_planner::profile::Profile;
use chase_sets_catalog_sync_scope_planner::{
    plan, plan_for_page,
    scrydex::{Counts, counts},
};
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
        let found = Counts::deserialize(&asked["counts"])?;
        // A plan names the counts it needs whether it had them or not.
        let needs = |plan: &Value| {
            let counts = counts(plan, &profiles).into_iter().map(|count| {
                json!([
                    count.unit,
                    count.profile_key,
                    count.profile_version,
                    format!("{:?}", count.kind),
                    count.language,
                    count.set,
                ])
            });
            counts.collect::<Vec<_>>()
        };
        let plan = match asked["offerExtensionCards"] == true {
            true => plan_for_page,
            false => plan,
        };
        println!(
            "{}",
            match plan(&asked["scope"], &mappings, &profiles, &found) {
                Ok(plan) => json!({ "needs": needs(&plan), "plan": plan }),
                Err(words) => json!({ "refused": words }),
            }
        );
    }
    Ok(())
}
