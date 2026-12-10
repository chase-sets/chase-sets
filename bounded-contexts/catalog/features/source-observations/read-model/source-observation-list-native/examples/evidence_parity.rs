use catalog_source_observation_list::{
    Parameter, detail, evidence,
    product_contents::{Labels, label_reads},
};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    io::{self, Read},
};

// Fixture adapter for the owner's brace-token workspace catalog. The serving
// host will supply its translation function, not read fixture dictionaries.
fn render(mut template: &str, parameters: &Value) -> String {
    let mut text = String::new();
    while let Some(start) = template.find('{') {
        let after = &template[start + 1..];
        text.push_str(&template[..start]);
        let length = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || b"_.-".contains(b))
            .count();
        if length > 0 && after.as_bytes().get(length) == Some(&b'}') {
            let value = &parameters[&after[..length]];
            match value {
                Value::String(value) => text.push_str(value),
                Value::Number(_) | Value::Bool(_) => text.push_str(&value.to_string()),
                _ => text.push_str(&template[start..start + length + 2]),
            }
            template = &after[length + 1..];
        } else {
            text.push('{');
            template = after;
        }
    }
    text.push_str(template);
    text
}

fn run(frame: Value) -> Option<Value> {
    let labels = match frame.get("labelRows")? {
        Value::Null => Labels::default(),
        rows => Labels::from_projection_rows(
            rows.get("contentTypes")?.as_array()?,
            rows.get("inclusionPolicies")?.as_array()?,
        )
        .ok()?,
    };
    let id = frame.get("id")?.as_str()?;
    let select = detail::plan(id);
    let [Parameter::Text(bound_id)] = select.parameters.as_slice() else {
        return None;
    };
    let catalog = frame.get("catalog")?.as_object()?;
    let untranslated = Cell::new(false);
    let copy = |key: &str, params: &Value| {
        if let Some(template) = catalog.get(key).and_then(Value::as_str) {
            render(template, params)
        } else {
            untranslated.set(true);
            String::new()
        }
    };
    let body = match frame.get("rows")?.as_array()?.first() {
        Some(row) => {
            evidence::body(id, row, frame.get("canManage")?.as_bool()?, &labels, copy).ok()?
        }
        None => Value::Null,
    };
    (!untranslated.get()).then(|| {
        json!({
            "statement": { "sql": select.sql, "parameters": [bound_id] },
            "labelStatements": label_reads().map(|read| json!({ "sql": read.sql, "parameters": [] })),
            "body": body,
        })
    })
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
                "Invalid synthetic Catalog evidence frame",
            )
        })?;
    println!("{output}");
    Ok(())
}
