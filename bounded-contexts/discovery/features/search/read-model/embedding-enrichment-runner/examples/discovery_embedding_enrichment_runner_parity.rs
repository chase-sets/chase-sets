//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_embedding_enrichment_runner::postgres::*;
use chase_sets_discovery_voyage::{Settings, Voyage, keep};
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    time::Duration,
};
use url::Url;

const DB: &str = "discovery_embedding_enrichment_runner_parity";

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
        || parsed.path() != "/discovery_embedding_enrichment_runner_parity"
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
    let comment = format!("embedding-enrichment-runner-parity:{marker}");
    // `vector` and the deployed tables are in `public`.
    let target = endpoint(
        &data,
        "target",
        "public",
        "embedding_enrichment_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "embedding_enrichment_control",
        "embedding_enrichment_lease_writer",
        &comment,
    )?;
    // The host names the account once, before its first pass. The stand-in is on this machine.
    let base = data.get("endpoint")?.as_str()?;
    let number = |name: &str| data.get(name)?.as_u64();
    let millis = |name: &str| number(name).map(Duration::from_millis);
    let settings = Settings {
        model: data.get("model")?.as_str()?.to_owned(),
        batch: usize::try_from(number("batchSize")?).ok()?,
        timeout: millis("timeoutMs")?,
        attempts: u32::try_from(number("maxAttempts")?).ok()?,
        backoff: millis("retryBackoffBaseMs")?,
        longest_backoff: millis("retryBackoffMaxMs")?,
    };
    let key = data.get("apiKey")?.as_str()?;
    if !base.starts_with("http://127.0.0.1:") || !keep(Voyage::new(key, Some(base), settings)?) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    // One for each process, as the host has: a lease can be taken again by its owner.
    let owner = format!("embedding-enrichment-native-{}", std::process::id());
    Some(
        match run_enrichment(interval, target, control, &owner).await {
            Ok(done) => match done.pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => {
                    let mut receipt = format!("ran {due} {ran} {acted}");
                    for failed in done.failed {
                        let code = failed.code.as_deref().unwrap_or("-");
                        receipt.push_str(&format!(" {}:{code}", failed.item));
                    }
                    for (name, amount) in done.amounts {
                        receipt.push_str(&format!(" {name}={amount}"));
                    }
                    receipt
                }
            },
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Handler) => "item refused".into(),
            Err(Error::Database) => "database refused".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(_) => "pass refused".into(),
        },
    )
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipt = if input.len() <= 16384
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
