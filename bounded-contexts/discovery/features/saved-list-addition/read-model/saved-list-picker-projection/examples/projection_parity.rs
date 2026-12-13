use std::io::{self, Read};

use chase_sets_discovery_saved_list_picker_projection::{Event, plan};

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
        .map(plan)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    serde_json::to_string(&planned).ok()
}

fn main() -> Result<(), &'static str> {
    println!(
        "{}",
        convert().ok_or("Saved List picker projection parity input refused")?
    );
    Ok(())
}
