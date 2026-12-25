//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_google_shopping_sync_runner::{Mode, Settings, postgres::*};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "discovery_google_shopping_sync_runner_parity";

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
        || parsed.path() != "/discovery_google_shopping_sync_runner_parity"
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
    let comment = format!("google-shopping-sync-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "public",
        "google_shopping_sync_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "google_shopping_sync_control",
        "google_shopping_sync_lease_writer",
        &comment,
    )?;
    let mode = match data.get("mode")?.as_str()? {
        "dry-run" => Mode::DryRun,
        "live" => Mode::Live,
        _ => return None,
    };
    let number = |name: &str| data.get(name)?.as_f64();
    // The host names the settings once, before its first pass.
    if !keep(Settings::new(
        mode,
        number("maintenanceBatchSize")?,
        number("refreshWindowDays")?,
        number("diagnosticsBatchSize")?,
    )) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    // One for each process, as the host has: a lease can be taken again by its owner.
    let owner = format!("google-shopping-sync-native-{}", std::process::id());
    let pass = match data.get("job")?.as_str()? {
        "maintenance" => run_maintenance(interval, target, control, &owner).await,
        "diagnostics" => run_diagnostics(interval, target, control, &owner).await,
        _ => return None,
    };
    Some(
        match pass {
            Ok(JobPass::Contended) => "contended",
            Ok(JobPass::NotDue) => "not due",
            Ok(JobPass::Ran { due, ran, acted }) => {
                return Some(format!("ran {due} {ran} {acted}"));
            }
            Err(Error::Identity) => "identity refused",
            Err(Error::Lease) => "lease lost",
            Err(Error::Handler) => "job refused",
            Err(Error::Database) => "database refused",
            Err(Error::Drain) => "drain unconfirmed",
            Err(_) => "pass refused",
        }
        .into(),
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
