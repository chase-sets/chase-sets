use std::io::{self, Read};

use catalog_source_observation_list::merge_candidates::{Bind, Refusal, Select, plan, reply};
use serde_json::{Value, json};

fn statement(select: Select<'_>) -> Value {
    let parameters: Vec<_> = select
        .parameters
        .into_iter()
        .map(|bind| match bind {
            Bind::Text(value) => json!(value),
            Bind::Integer(value) => json!(value),
        })
        .collect();
    json!({"sql": select.sql, "parameters": parameters})
}

fn compare(input: Value) -> Option<Value> {
    let permissions = match input.get("permissions")? {
        Value::Null => None,
        Value::Array(values) => Some(
            values
                .iter()
                .map(Value::as_str)
                .collect::<Option<Vec<_>>>()?,
        ),
        _ => return None,
    };
    let query = input.get("query")?.as_object()?;
    let planned = plan(permissions.as_deref(), |key| {
        query.get(key).and_then(Value::as_str)
    });
    let read = match planned {
        Ok(read) => read,
        Err(Refusal::AuthenticationRequired) => {
            return Some(json!({"status": 401, "statements": []}));
        }
        Err(Refusal::Forbidden) => return Some(json!({"status": 403, "statements": []})),
    };
    let body = reply(
        input.get("total").and_then(Value::as_i64),
        input.get("items")?.as_array()?.clone(),
    )
    .ok()?;
    Some(json!({
        "status": 200,
        "statements": [statement(read.count), statement(read.page)],
        "body": {"items": body.items, "total": body.total}
    }))
}

fn main() -> io::Result<()> {
    const MAX_BYTES: u64 = 128 * 1024;
    let mut bytes = Vec::new();
    io::stdin().take(MAX_BYTES + 1).read_to_end(&mut bytes)?;
    let response = (bytes.len() as u64 <= MAX_BYTES)
        .then(|| serde_json::from_slice(&bytes).ok())
        .flatten()
        .and_then(compare)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid Catalog merge candidate fixture",
            )
        })?;
    println!("{response}");
    Ok(())
}
