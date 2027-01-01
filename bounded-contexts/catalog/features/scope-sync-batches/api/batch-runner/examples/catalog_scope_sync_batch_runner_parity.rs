//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_catalog_integration_jobs_runner::postgres as imports;
use chase_sets_catalog_scope_sync_batch_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts::keep;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "catalog_scope_sync_batch_runner_parity";

fn endpoint<'a>(
    v: &'a Value,
    key: &str,
    schema: &'a str,
    role: &'a str,
    comment: &'a str,
) -> Option<Endpoint<'a>> {
    let login = v.get(key)?.as_str()?;
    let parsed = Url::parse(login).ok()?;
    let fixture = parsed.host_str() == Some("localhost")
        && matches!(parsed.port(), Some(p) if p > 0 && p != 5432)
        && parsed.path() == format!("/{DB}")
        && parsed.username() == role;
    fixture.then_some(Endpoint {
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
    let comment = format!("catalog-scope-sync-batch-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "scope_sync_native",
        "scope_sync_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "scope_sync_control",
        "scope_sync_lease_writer",
        &comment,
    )?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let set = |name: &str| data["variables"][name].as_str().map(str::to_owned);
    let settings = Settings::read(set).ok()?;
    let ran = match data["lane"].as_str() {
        None => run_served(interval, target, control, owner, &settings).await,
        // The pass is the import lane's, as the host has it, and the stand-in answers for every
        // provider.
        Some(base) => {
            let lane = imports::Settings::read(set, Some(base)).ok()?;
            // The lane is not asked for anything that another context holds.
            let has_all = base.starts_with("http://127.0.0.1:")
                && set_up(settings)
                && keep([("marketplace", target)]);
            if !has_all {
                return None;
            }
            let before: imports::Before = |steps, owner| Box::pin(see_to(steps, owner));
            imports::run_joined(before, interval, target, control, owner, lane).await
        }
    };
    Some(
        match ran {
            Ok(done) => match done.pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { ran, acted, .. } if done.failed.is_empty() => {
                    format!("ran {ran} {acted}")
                }
                JobPass::Ran { ran, acted, .. } => {
                    format!("ran {ran} {acted} hindered {}", done.failed.len())
                }
            },
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Handler | Error::State) => "scope refused".into(),
            Err(Error::Database) => "database refused".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(Error::Session) => "session refused".into(),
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
        probe(v).await
    } else {
        None
    };
    let receipt = receipt.unwrap_or_else(|| "fixture refused".into());
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
