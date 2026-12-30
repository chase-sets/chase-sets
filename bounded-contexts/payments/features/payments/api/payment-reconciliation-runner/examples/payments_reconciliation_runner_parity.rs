//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_payments_payment_outcome_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts;
use chase_sets_stripe::{Stripe, keep};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "payments_reconciliation_runner_parity";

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
        || parsed.path() != "/payments_reconciliation_runner_parity"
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
    let comment = format!("payment-reconciliation-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "payment_reconciliation_native",
        "payment_reconciliation_target_writer",
        &comment,
    )?;
    let settlement = endpoint(
        &data,
        "settlement",
        "payment_reconciliation_settlement_native",
        "payment_reconciliation_settlement_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "payment_reconciliation_control",
        "payment_reconciliation_lease_writer",
        &comment,
    )?;
    // The host names both once, before its first pass. The stand-in is on this machine.
    let base = data.get("base")?.as_str()?;
    if !base.starts_with("http://127.0.0.1:")
        || !keep(Stripe::new(data.get("key")?.as_str()?, Some(base))?)
        || !contexts::keep([("settlement", settlement)])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let pass = run_payment_reconciliation(interval, target, control, owner).await;
    Some(match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                done.failed
                    .iter()
                    .fold(format!("ran {due} {ran} {acted}"), |receipt, failed| {
                        let code = failed.code.as_deref().unwrap_or("-");
                        format!("{receipt} {}={code}", failed.item)
                    })
            }
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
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
        probe(v).await.unwrap_or_else(|| "fixture refused".into())
    } else {
        "fixture refused".into()
    };
    serde_json::to_writer(io::stdout().lock(), &receipt)?;
    io::stdout().lock().write_all(b"\n")
}
