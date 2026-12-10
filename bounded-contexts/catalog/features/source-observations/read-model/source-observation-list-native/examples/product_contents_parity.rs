use catalog_source_observation_list::product_contents::{Labels, compose};
use serde_json::Value;
use std::io::{self, Read};

fn run(frame: Value) -> Option<Value> {
    let labels = Labels {
        content_types: serde_json::from_value(frame.get("contentTypes")?.clone()).ok()?,
        inclusion_policies: serde_json::from_value(frame.get("inclusionPolicies")?.clone()).ok()?,
    };
    compose(frame.get("observation")?, &labels).ok()
}

fn main() -> io::Result<()> {
    const MAX_FRAME_BYTES: u64 = 128 * 1024;
    let mut input = vec![];
    io::stdin()
        .take(MAX_FRAME_BYTES + 1)
        .read_to_end(&mut input)?;
    let output = (input.len() as u64 <= MAX_FRAME_BYTES)
        .then(|| serde_json::from_slice(&input).ok())
        .flatten()
        .and_then(run)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid synthetic Product Contents frame",
            )
        })?;
    println!("{output}");
    Ok(())
}
