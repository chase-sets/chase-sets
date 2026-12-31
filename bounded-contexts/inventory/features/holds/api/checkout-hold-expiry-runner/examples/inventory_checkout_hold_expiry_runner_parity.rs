//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_inventory_checkout_hold_expiry_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "inventory_checkout_hold_expiry_runner_parity";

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
    let comment = format!("inventory-checkout-hold-expiry-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "hold_expiry_native",
        "hold_expiry_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "hold_expiry_control",
        "hold_expiry_lease_writer",
        &comment,
    )?;
    let requests = endpoint(
        &data,
        "requests",
        "hold_expiry_requests",
        "hold_expiry_request_writer",
        &comment,
    )?;
    if !contexts::keep([(FURTHER[0], requests)]) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let pass = run_checkout_hold_expiry(interval, target, control, owner).await;
    Some(match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                let failed: Vec<String> = done
                    .failed
                    .iter()
                    .map(|failed| {
                        format!(
                            "{}={}",
                            failed.item,
                            failed.code.as_deref().unwrap_or("none")
                        )
                    })
                    .collect();
                format!("ran {due} {ran} {acted} failed {}", failed.join(" "))
            }
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler | Error::State) => "state refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(Error::Session) => "session refused".into(),
        Err(_) => "pass refused".into(),
    })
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
