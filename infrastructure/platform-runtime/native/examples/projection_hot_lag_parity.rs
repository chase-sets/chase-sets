use std::io;

use chase_sets_platform_runtime::{WakeTimestampSource, attribute_projection_hot_lag};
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
    let timestamp_source = match input["timestampSource"].as_str() {
        Some("live-worker") => WakeTimestampSource::LiveWorker,
        Some("serialized-snapshot") => WakeTimestampSource::SerializedSnapshot,
        _ => return Err("missing or invalid wake timestamp source".into()),
    };
    println!(
        "{}",
        attribute_projection_hot_lag(
            checked_at,
            &input["workerStatus"],
            &input["projectionStatus"],
            outcomes,
            timestamp_source,
        )
    );
    Ok(())
}
