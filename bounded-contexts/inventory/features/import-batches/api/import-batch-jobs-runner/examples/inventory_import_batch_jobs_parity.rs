//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_inventory_import_batch_jobs_runner::postgres::*;
use chase_sets_projection_runner::postgres::{
    append::commit_wakes, contexts, lane::worker_stopping,
};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    thread,
};
use url::Url;

const DB: &str = "inventory_import_batch_jobs_parity";
/// What a draft listing offers at most that Marketplace never accepts here.
const REFUSED: i64 = 7;

fn endpoint<'a>(
    v: &'a Value,
    key: &str,
    schema: &'a str,
    role: &'a str,
    comment: &'a str,
) -> Option<Endpoint<'a>> {
    let login = v.get(key)?.as_str()?;
    let parsed = Url::parse(login).ok()?;
    if parsed.host_str() != Some("localhost")
        || !matches!(parsed.port(), Some(p) if p > 0 && p != 5432)
        || parsed.path() != "/inventory_import_batch_jobs_parity"
        || parsed.username() != role
    {
        return None;
    }
    Some(Endpoint {
        url: login,
        database: DB,
        role,
        schema,
        database_comment: Some(comment),
    })
}

/// Stands in for Marketplace, as the spec's own does for the incumbent.
async fn accept(_: &mut Steps<'_>, claimed: &Claimed) -> Result<Result<Value, Refusal>, Error> {
    match claimed.message["snapshot"]["quantityCap"].as_i64() {
        Some(REFUSED) => Ok(Err(Refusal {
            code: "inventory-draft-conflict:unexpected-failure",
            permanent: true,
        })),
        _ => Ok(Ok(json!({ "accepted": claimed.message_id }))),
    }
}

/// The counts a pass gave, and how many items it named as failed. The worker takes no
/// reply with more of those than were left of what was due.
fn receipt(done: &Done) -> String {
    let failed = done.failed.len() as u64;
    match done.pass {
        JobPass::Contended => "contended".into(),
        JobPass::NotDue => "not due".into(),
        JobPass::Ran { due, ran, acted } if ran + failed > due || acted > ran => "malformed".into(),
        JobPass::Ran { due, ran, acted } => {
            format!("ran {due} {ran} {acted} {failed}")
        }
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("inventory-import-batch-jobs-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "import_batch_jobs_native",
        "import_batch_jobs_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "import_batch_jobs_control",
        "import_batch_jobs_lease_writer",
        &comment,
    )?;
    // Where a request that reserved an item's stock says how it ended.
    let requests = endpoint(
        &data,
        "requests",
        "import_batch_jobs_requests",
        "import_batch_jobs_request_writer",
        &comment,
    )?;
    if !contexts::keep([("marketplace", requests)]) {
        return None;
    }
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["inventory".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    Some(
        match run_import_batches(accept, interval, target, control, owner).await {
            Ok(done) => receipt(&done),
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Handler) => "item refused".into(),
            Err(Error::Database) => "database refused".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(_) => "pass refused".into(),
        },
    )
}

/// The next line of the input, or nothing where it ends or is too long.
fn line() -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    io::stdin()
        .lock()
        .take(16385)
        .read_until(b'\n', &mut line)?;
    Ok(if line.len() > 16384 { Vec::new() } else { line })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let input = serde_json::from_slice(&line()?);
    // As the host does once the worker asks it to stop.
    thread::spawn(|| {
        if line().is_ok_and(|line| line == b"stop\n") {
            worker_stopping();
        }
    });
    let receipt = match input {
        Ok(v) => probe(v).await,
        Err(_) => None,
    };
    let receipt = receipt.unwrap_or_else(|| "fixture refused".into());
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
