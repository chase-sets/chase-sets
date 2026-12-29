//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_catalog_integration_jobs_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, lane::worker_stopping};
use serde_json::Value;
use std::{
    io::{self, BufRead, Read, Write},
    thread,
};
use url::Url;

const DB: &str = "catalog_integration_jobs_runner_parity";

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
        || parsed.path() != "/catalog_integration_jobs_runner_parity"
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

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("catalog-integration-jobs-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "integration_jobs_native",
        "integration_jobs_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "integration_jobs_control",
        "integration_jobs_lease_writer",
        &comment,
    )?;
    // The stand-in answers for every provider and is on this machine.
    let base = data.get("base")?.as_str()?;
    if !base.starts_with("http://127.0.0.1:") {
        return None;
    }
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["catalog".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let setting = |name: &str| Some(data.get("settings")?.get(name)?.as_str()?.to_owned());
    let settings = match Settings::read(setting, Some(base)) {
        Ok(settings) => settings,
        Err("stand-in") => return None,
        Err(_) => return Some("settings refused".into()),
    };
    let ran = run_served(interval, target, control, owner, settings).await;
    Some(match ran {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                format!("ran {due} {ran} {acted} {}", done.failed.len())
            }
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(Error::Session) => "session refused".into(),
        Err(_) => "pass refused".into(),
    })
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
