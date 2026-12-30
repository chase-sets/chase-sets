//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_settlement_payout_check_runner::postgres::*;
use chase_sets_settlement_wallet_funding_source_runner::postgres::prepaid_balance;
use chase_sets_stripe::{Stripe, keep};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "settlement_payout_reconciliation_runner_parity";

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
        || parsed.path() != "/settlement_payout_reconciliation_runner_parity"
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
    let comment = format!("payout-reconciliation-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "payout_reconciliation_native",
        "payout_reconciliation_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "payout_reconciliation_control",
        "payout_reconciliation_lease_writer",
        &comment,
    )?;
    // The host names the account once, before its first pass. The stand-in is on this machine.
    let base = data.get("base")?.as_str()?;
    if !base.starts_with("http://127.0.0.1:")
        || !keep(Stripe::new(data.get("key")?.as_str()?, Some(base))?)
    {
        return None;
    }
    // Nor can Payments be asked here, which the host names as a further context.
    if !prepaid_balance(data.get("prepaid")?.as_bool()?) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let pass = match data.get("job")?.as_str()? {
        "scheduled" => run_payout_reconciliation(interval, target, control, owner).await,
        "requested" => run_requested_payouts(interval, target, control, owner).await,
        _ => return None,
    };
    Some(match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                let mut receipt = format!("ran {due} {ran} {acted}");
                for failed in &done.failed {
                    let code = failed.code.as_deref().unwrap_or("-");
                    receipt += &format!(" {}:{code}", failed.item);
                }
                for (name, amount) in &done.amounts {
                    receipt += &format!(" {name}:{amount}");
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
