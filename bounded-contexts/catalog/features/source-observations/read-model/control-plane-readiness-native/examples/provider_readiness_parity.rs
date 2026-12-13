use std::io::{self, Read};

use catalog_control_plane_readiness::{Readiness, project};

fn compare_fixture() -> Option<String> {
    const MAX_BYTES: u64 = 128 * 1024;
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() as u64 > MAX_BYTES {
        return None;
    }
    let cases: Vec<Readiness> = serde_json::from_slice(&input).ok()?;
    let results = cases
        .iter()
        .map(project)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    serde_json::to_string(&results).ok()
}

fn main() -> Result<(), &'static str> {
    println!(
        "{}",
        compare_fixture().ok_or("provider readiness fixture refused")?
    );
    Ok(())
}
