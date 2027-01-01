//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_catalog_bulk_review_jobs_runner::{
    postgres::{
        pictures::{BucketSettings, Studio, StudioSettings},
        *,
    },
    promotion::rollout::{Rollout, Work},
};
use chase_sets_projection_runner::{
    postgres::{append::commit_wakes, contexts::keep, lane::worker_stopping},
    signals,
};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, Read, Write},
    sync::Arc,
    thread,
};
use url::Url;

const DB: &str = "catalog_bulk_review_jobs_runner_parity";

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
        || parsed.path() != "/catalog_bulk_review_jobs_runner_parity"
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

/// How many counts a pass gave, and how many jobs it named as failed.
fn receipt(done: &Done) -> String {
    match done.pass {
        JobPass::Contended => "contended".into(),
        JobPass::NotDue => "not due".into(),
        JobPass::Ran { due, ran, acted } => {
            format!("ran {due} {ran} {acted} {}", done.failed.len())
        }
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("catalog-bulk-review-jobs-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "bulk_review_jobs_native",
        "bulk_review_jobs_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "bulk_review_jobs_control",
        "bulk_review_jobs_lease_writer",
        &comment,
    )?;
    // The host names both once, before its first pass.
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["catalog".into()])
    {
        return None;
    }
    if data.get("terminals").is_some()
        && !keep([(
            "marketplace",
            endpoint(
                &data,
                "terminals",
                "bulk_review_jobs_terminals",
                "bulk_review_jobs_terminal_writer",
                &comment,
            )?,
        )])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let setting = |name: &str| Some(data.get("settings")?.get(name)?.as_str()?.to_owned());
    let settings = Settings {
        windows: data.get("windows").and_then(Value::as_bool) == Some(true),
        promotions: Rollout::read(Work::Promotion, setting).ok()?,
        reapplies: Rollout::read(Work::Reapply, setting).ok()?,
        pictures: match data.get("pictures") {
            None => None,
            Some(of) => Some(Arc::new(studio(of)?)),
        },
    };
    // As a host does, which is refused where a window may be armed.
    let hosted = data.get("hosted").and_then(Value::as_bool) == Some(true);
    let ran = if hosted {
        if !chase_sets_catalog_bulk_review_jobs_runner::postgres::keep(settings) {
            return Some("settings refused".into());
        }
        run_bulk_reviews(interval, target, control, owner).await
    } else {
        run_served(interval, target, control, owner, settings).await
    };
    Some(match ran {
        Ok(done) => receipt(&done),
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
    // What the host would count, one to a line.
    signals::watch(
        |name, labels| eprintln!("{}", json!([name, labels])),
        |_, _, _| {},
    );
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
