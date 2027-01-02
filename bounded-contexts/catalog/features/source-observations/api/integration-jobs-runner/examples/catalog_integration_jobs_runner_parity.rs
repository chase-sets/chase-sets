//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_catalog_bulk_review_jobs_runner::postgres::pictures::{
    BucketSettings, Studio, StudioSettings,
};
use chase_sets_catalog_integration_jobs_runner::postgres::*;
use chase_sets_projection_runner::postgres::{
    append::commit_wakes, contexts::keep, lane::worker_stopping,
};
use serde_json::Value;
use std::{
    io::{self, BufRead, Read, Write},
    sync::Arc,
    thread,
    time::Duration,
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

/// A studio that asks and keeps everything on this machine.
fn studio(of: &Value) -> Option<Studio> {
    let text = |member: &str| of.get(member)?.as_str();
    let here = text("here")?;
    Studio::new(StudioSettings {
        maker: text("maker")?.into(),
        library: text("library")?.into(),
        bucket: BucketSettings {
            bucket: text("bucket")?,
            region: "fixture",
            endpoint: Some(here),
            access_key_id: "fixture",
            secret_access_key: "fixture",
            path_style: true,
        },
        public_url: text("publicUrl")?,
        stand_in: Some(here),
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
    let terminals = endpoint(
        &data,
        "terminals",
        "integration_jobs_terminals",
        "integration_jobs_terminal_writer",
        &comment,
    )?;
    // The host names it once, before its first pass.
    if !keep([("marketplace", terminals)]) {
        return None;
    }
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
        Ok(settings) => match data.get("pictures") {
            None => settings,
            Some(of) => settings.with_pictures(Arc::new(studio(of)?)),
        },
        Err("stand-in") => return None,
        Err(_) => return Some("settings refused".into()),
    };
    // Several as one worker makes them, which keeps its settings from one to the next.
    let count = data.get("passes").and_then(Value::as_u64).unwrap_or(1);
    let rest = data.get("rest").and_then(Value::as_u64).unwrap_or(0);
    let mut receipts = Vec::new();
    for turn in 0..count {
        if turn > 0 {
            thread::sleep(Duration::from_millis(rest));
        }
        let settings = settings.clone();
        receipts.push(said(
            run_served(interval, target, control, owner, settings).await,
        ));
    }
    Some(receipts.join("; "))
}

/// What a pass did, in fixed words.
fn said(ran: Result<Done, Error>) -> String {
    match ran {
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
    }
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
