//! Reads stored facts as JSON from stdin and prints each one's planned
//! statement (or null), for the TypeScript comparison with the incumbent.
use std::io::{self, Read};

use chase_sets_inventory_channel_allocation_projection::{Event, plan};

fn convert() -> Option<String> {
    const MAX_BYTES: u64 = 128 * 1024;
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() as u64 > MAX_BYTES {
        return None;
    }
    let events: Vec<Event> = serde_json::from_slice(&input).ok()?;
    let planned = events
        .iter()
        .map(|event| plan(event).map_err(|refusal| format!("{refusal:?}")))
        .collect::<Vec<_>>();
    serde_json::to_string(&planned).ok()
}

fn main() -> Result<(), &'static str> {
    println!(
        "{}",
        convert().ok_or("channel allocation projection parity input refused")?
    );
    Ok(())
}
