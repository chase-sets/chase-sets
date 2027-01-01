use std::io;

use chase_sets_platform_runtime::attribute_projection_hot_lag;
use serde_json::Value;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let input: Value = serde_json::from_reader(io::stdin().lock())?;
    let checked_at = input["checkedAt"]
        .as_str()
        .ok_or("missing observation timestamp")?;
    let outcomes = input["wakeOutcomes"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    println!(
        "{}",
        attribute_projection_hot_lag(
            checked_at,
            &input["workerStatus"],
            &input["projectionStatus"],
            outcomes,
        )
    );
    Ok(())
}
