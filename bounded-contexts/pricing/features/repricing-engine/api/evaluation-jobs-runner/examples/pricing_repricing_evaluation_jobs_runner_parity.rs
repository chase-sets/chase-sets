//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
// As in the crate itself.
#![recursion_limit = "256"]

use chase_sets_marketplace_listing_command_runner::postgres::TARGET as MARKETPLACE;
use chase_sets_pricing_repricing_evaluation_jobs_runner::postgres::*;
use chase_sets_projection_runner::postgres::{
    append::commit_wakes, contexts, lane::worker_stopping,
};
use serde_json::Value;
use std::{
    io::{self, BufRead, Read, Write},
    thread,
};
use url::Url;

const DB: &str = "pricing_repricing_evaluation_jobs_runner_parity";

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
        || parsed.path() != "/pricing_repricing_evaluation_jobs_runner_parity"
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
    let comment = format!("pricing-repricing-evaluation-jobs-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "repricing_jobs_native",
        "repricing_jobs_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "repricing_jobs_control",
        "repricing_jobs_lease_writer",
        &comment,
    )?;
    let mut further = Vec::new();
    for (context, (key, schema, role)) in FURTHER.iter().zip([
        (
            "marketplace",
            "repricing_jobs_marketplace",
            "repricing_jobs_listing_writer",
        ),
        (
            "terms",
            "repricing_jobs_terms",
            "repricing_jobs_terms_reader",
        ),
        (
            "inventory",
            "repricing_jobs_inventory",
            "repricing_jobs_stock_reader",
        ),
    ]) {
        further.push((*context, endpoint(&data, key, schema, role, &comment)?));
    }
    if !contexts::keep(further) || !commit_wakes(vec![MARKETPLACE.into()]) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    Some(
        match run_evaluations(interval, target, control, owner).await {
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
