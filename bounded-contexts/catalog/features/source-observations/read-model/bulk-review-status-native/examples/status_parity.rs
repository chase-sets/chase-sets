use catalog_observation_bulk_review_status::{InvalidJob, Owner, read_status};
use serde_json::{Value, json};
use std::io::{self, Read};

fn compare(frame: Value) -> Option<Value> {
    let id = frame["id"].as_str()?;
    let owner = Owner {
        tenant: frame["owner"]["tenantId"].as_str()?,
        account: frame["owner"]["audit"]["forAccountId"].as_str()?,
        user: frame["owner"]["audit"]["performedByUserId"].as_str()?,
    };
    let mut replies = frame["rows"].as_array()?.iter();
    let mut reads = vec![];
    let job = read_status(id, owner, |_, sql, parameters| {
        reads.push(json!({ "sql": sql, "parameters": parameters }));
        let row = replies.next().ok_or(InvalidJob::StoredRecord)?;
        Ok::<_, InvalidJob>((!row.is_null()).then(|| row.clone()))
    });
    if replies.next().is_some() {
        return None;
    }
    let (status, body) = match job {
        Ok(Some(body)) => (200, body),
        Ok(None) => (404, Value::Null),
        Err(_) => (500, Value::Null),
    };
    Some(json!({ "reads": reads, "status": status, "body": body }))
}

fn main() -> io::Result<()> {
    const LIMIT: u64 = 128 * 1024;
    let mut buffer = vec![];
    io::stdin().take(LIMIT + 1).read_to_end(&mut buffer)?;
    let output = (buffer.len() as u64 <= LIMIT)
        .then(|| serde_json::from_slice(&buffer).ok())
        .flatten()
        .and_then(compare)
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid synthetic job-status frame",
            )
        })?;
    println!("{output}");
    Ok(())
}
