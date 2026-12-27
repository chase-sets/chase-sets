//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_marketplace_listing_command_runner::postgres::TARGET as MARKETPLACE;
use chase_sets_pricing_recommendation_jobs_runner::postgres::*;
use chase_sets_projection_runner::postgres::{
    append::commit_wakes, contexts, lane::worker_stopping,
};
use serde_json::Value;
use std::{
    io::{self, BufRead, Read, Write},
    thread,
};
use url::Url;

const DB: &str = "pricing_recommendation_jobs_runner_parity";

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
        || parsed.path() != "/pricing_recommendation_jobs_runner_parity"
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
    let comment = format!("pricing-recommendation-jobs-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "recommendation_jobs_native",
        "recommendation_jobs_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "recommendation_jobs_control",
        "recommendation_jobs_lease_writer",
        &comment,
    )?;
    // Only an apply goes to other contexts.
    if data.get("marketplace").is_some() {
        let marketplace = endpoint(
            &data,
            "marketplace",
            "recommendation_jobs_marketplace",
            "recommendation_jobs_listing_writer",
            &comment,
        )?;
        let terms = endpoint(
            &data,
            "terms",
            "recommendation_jobs_terms",
            "recommendation_jobs_terms_reader",
            &comment,
        )?;
        let further = FURTHER.iter().copied().zip([marketplace, terms]);
        if !contexts::keep(further) || !commit_wakes(vec![MARKETPLACE.into()]) {
            return None;
        }
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    Some(
        match run_recommendations(interval, target, control, owner).await {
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
