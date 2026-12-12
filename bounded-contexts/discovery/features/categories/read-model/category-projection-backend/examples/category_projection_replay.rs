use chase_sets_discovery_category_projection::{CatalogTransportEvent, apply::apply};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{self, Read};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    event: CatalogTransportEvent,
    slots: Vec<Value>,
}

// Return fixed SQL and indices into the fixture-owned typed value dictionary,
// never raw row data, slug, IDs, connection settings or transaction control.
// Each refusal names its stage so a bind-dictionary miss cannot pass for a decode refusal.
fn prepare() -> Result<Vec<Value>, &'static str> {
    const INPUT: &str = "category fixture input refused";
    let mut bytes = Vec::new();
    io::stdin()
        .take(65_537)
        .read_to_end(&mut bytes)
        .map_err(|_| INPUT)?;
    if bytes.len() > 65_536 {
        return Err(INPUT);
    }
    let input: Input = serde_json::from_slice(&bytes).map_err(|_| INPUT)?;
    let plan = input
        .event
        .plan()
        .map_err(|_| "category fixture decode refused")?;
    let mut frames = Vec::new();
    apply(&plan, |sql, binds| {
        let indices = binds
            .iter()
            .map(|b| {
                let value = serde_json::to_value(b).ok()?;
                input.slots.iter().position(|slot| *slot == value)
            })
            .collect::<Option<Vec<_>>>()
            .ok_or(())?;
        frames.push(json!({"sql":sql, "slots":indices}));
        Ok::<(), ()>(())
    })
    .map_err(|_| "category fixture bind refused")?;
    Ok(frames)
}

fn main() -> Result<(), &'static str> {
    let frames = prepare()?;
    serde_json::to_writer(io::stdout().lock(), &frames)
        .map_err(|_| "category fixture output failed")
}
