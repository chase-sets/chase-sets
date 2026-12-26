//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channels_live_export_snapshot_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts::keep};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "channels_live_export_snapshots_parity";
const OWNER: &str = "channels-live-export-snapshots-native";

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
        || parsed.path() != "/channels_live_export_snapshots_parity"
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
    let comment = format!("channels-live-export-snapshots-parity:{marker}");
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["channels".into(), "marketplace".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let target = endpoint(
        &data,
        "target",
        "live_exports_native",
        "live_exports_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "live_exports_control",
        "live_exports_lease_writer",
        &comment,
    )?;
    // The host names these once, before its first pass.
    let inventory = endpoint(
        &data,
        "inventory",
        "live_exports_native_inventory",
        "live_exports_inventory_writer",
        &comment,
    )?;
    let marketplace = endpoint(
        &data,
        "marketplace",
        "live_exports_native_marketplace",
        "live_exports_marketplace_writer",
        &comment,
    )?;
    let named = FURTHER.iter().copied().zip([inventory, marketplace]);
    if !keep(named) {
        return None;
    }
    Some(
        match run_live_export_snapshots(interval, target, control, OWNER).await {
            Ok(Done { pass, failed, .. }) => {
                let mut receipt = match pass {
                    JobPass::Contended => "contended".into(),
                    JobPass::NotDue => "not due".into(),
                    JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
                };
                for Failed { item, code } in failed {
                    let code = code.as_deref().unwrap_or("unknown");
                    receipt.push_str(&format!(" {item}:{code}"));
                }
                receipt
            }
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Lease) => "lease lost".into(),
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
