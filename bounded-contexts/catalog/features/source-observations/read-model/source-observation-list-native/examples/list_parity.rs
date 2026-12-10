use catalog_source_observation_list::{ListInput, Parameter, Select, assemble, plan};
use serde_json::{Value, json};
use std::io::{self, Read};

fn statement(select: Select<'_>) -> Value {
    let parameters = select
        .parameters
        .into_iter()
        .map(|param| match param {
            Parameter::Text(value) => json!(value),
            Parameter::TextArray(values) => json!(values),
            Parameter::Integer(value) => json!(value),
        })
        .collect::<Vec<_>>();
    json!({ "sql": select.sql, "parameters": parameters })
}

fn compare_frame(frame: Value) -> Option<Value> {
    let query = frame.get("query")?.as_object()?;
    let text = |key| query.get(key).and_then(Value::as_str);
    let number = |key| query.get(key).and_then(Value::as_f64);
    let read = plan(ListInput {
        provider: text("provider"),
        source: text("source"),
        language: text("language"),
        product_line_id: text("productLineId"),
        series_id: text("seriesId"),
        expansion_id: text("expansionId"),
        set_id: text("setId"),
        status: text("status"),
        search: text("search"),
        limit: number("limit"),
        offset: number("offset"),
    });
    let statements = [statement(read.count), statement(read.page)];
    if frame.get("action").and_then(Value::as_str) == Some("plan") {
        if frame.get("items").is_some() || frame.get("total").is_some() {
            return None;
        }
        return Some(json!({ "statements": statements }));
    }
    let rows = frame.get("items")?.as_array()?.clone();
    let response = assemble(frame.get("total").and_then(Value::as_i64), rows).ok()?;
    Some(json!({
        "statements": statements,
        "body": {"items": response.items, "count": response.count, "total": response.total}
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
            io::Error::new(io::ErrorKind::InvalidData, "Invalid synthetic list frame")
        })?;
    println!("{output}");
    Ok(())
}
