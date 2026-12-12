use catalog_source_observation_list::{Parameter, detail};
use serde_json::{Value, json};
use std::io::{self, Read};

fn compare_frame(mut frame: Value) -> Option<Value> {
    let rows = frame
        .as_object_mut()?
        .remove("rows")?
        .as_array_mut()
        .map(std::mem::take)?;
    let select = detail::plan(frame.get("id")?.as_str()?);
    let [Parameter::Text(id)] = select.parameters.as_slice() else {
        return None;
    };
    Some(json!({
        "statement": { "sql": select.sql, "parameters": [id] },
        "body": detail::body(rows).ok()?,
    }))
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
        .and_then(compare_frame)
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidData, "Invalid synthetic detail frame")
        })?;
    println!("{output}");
    Ok(())
}
