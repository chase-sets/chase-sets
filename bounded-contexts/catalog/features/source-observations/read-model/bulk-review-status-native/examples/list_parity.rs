use catalog_observation_bulk_review_status::{
    Owner,
    list::{InvalidList, ListFilter, plan},
};
use serde_json::{Value, json};
use std::io::{self, Read};

fn compare(frame: Value) -> Option<Value> {
    let owner = Owner {
        tenant: frame["owner"]["tenantId"].as_str()?,
        account: frame["owner"]["audit"]["forAccountId"].as_str()?,
        user: frame["owner"]["audit"]["performedByUserId"].as_str()?,
    };
    let query = &frame["query"];
    let filter = ListFilter {
        scope_record_id: query["scopeRecordId"].as_str(),
        kind: query["kind"].as_str(),
        status: query["status"].as_str(),
        cursor: query["cursor"].as_str(),
    };
    let rows = frame["rows"].as_array()?;
    let read = match plan(filter, owner) {
        Ok(read) => read,
        Err(reason) if rows.is_empty() => {
            let code = match reason {
                InvalidList::Filter => "invalid_filter",
                InvalidList::Cursor => "invalid_cursor",
            };
            return Some(json!({ "reads": [], "status": 400, "body": null, "code": code }));
        }
        Err(_) => return None,
    };
    let query = read.query();
    let parameters: Vec<_> = query.params().iter().map(Value::from).collect();
    let reads = [json!({ "sql": query.sql(), "parameters": parameters })];
    Some(match read.finish(rows) {
        Ok(body) => json!({ "reads": reads, "status": 200, "body": body, "code": null }),
        Err(_) => json!({ "reads": reads, "status": 500, "body": null, "code": null }),
    })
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
            io::Error::new(io::ErrorKind::InvalidData, "Invalid synthetic list frame")
        })?;
    println!("{output}");
    Ok(())
}
