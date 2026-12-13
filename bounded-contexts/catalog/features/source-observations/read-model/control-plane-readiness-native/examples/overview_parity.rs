use std::io::{self, Read};

use catalog_control_plane_readiness::overview::{Snapshot, project};

fn project_fixture() -> Option<String> {
    const MAX_BYTES: u64 = 256 * 1024;
    let mut input = Vec::new();
    io::stdin()
        .take(MAX_BYTES + 1)
        .read_to_end(&mut input)
        .ok()?;
    if input.len() as u64 > MAX_BYTES {
        return None;
    }
    let cases: Vec<Snapshot> = serde_json::from_slice(&input).ok()?;
    let output = cases
        .iter()
        .map(project)
        .collect::<Result<Vec<_>, _>>()
        .ok()?;
    serde_json::to_string(&output).ok()
}

fn main() -> Result<(), &'static str> {
    println!(
        "{}",
        project_fixture().ok_or("Catalog control plane overview fixture refused")?
    );
    Ok(())
}
