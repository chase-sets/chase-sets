//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_ordering_payment_deadline_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts;
use chase_sets_stripe::{Stripe, keep};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "ordering_payment_deadline_runner_parity";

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
        || parsed.path() != "/ordering_payment_deadline_runner_parity"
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

fn told(pass: Result<Done, Error>) -> String {
    match pass {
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
    }
}

async fn probe(data: Value) -> Option<Vec<String>> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("payment-deadline-runner-parity:{marker}");
    let of = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let target = of(
        "target",
        "payment_deadline_native",
        "payment_deadline_target_writer",
    )?;
    let control = of(
        "control",
        "payment_deadline_control",
        "payment_deadline_lease_writer",
    )?;
    // A host that names no database for the payments has no such field.
    let payments = match data.get("payments") {
        None => None,
        Some(_) => Some(of(
            "payments",
            "payment_deadline_payments_native",
            "payment_deadline_payments_writer",
        )?),
    };
    // The host names each once, before its first pass. The stand-in is on this machine. The jobs
    // over lost disputes and refunds ask nobody else, and the first comes with the time it
    // begins at.
    let is_refunded = data.get("refunded").is_some();
    let is_named = match data.get("from") {
        _ if is_refunded => true,
        Some(at) => from(at.as_str()?.to_owned()),
        None => {
            let base = data.get("base")?.as_str()?;
            base.starts_with("http://127.0.0.1:")
                && keep(Stripe::new(data.get("key")?.as_str()?, Some(base))?)
        }
    };
    if !is_named || !contexts::keep(payments.map(|payments| (FURTHER[0], payments))) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let mut receipts = Vec::new();
    for _ in 0..data.get("passes")?.as_u64()? {
        receipts.push(told(match data.get("from") {
            _ if is_refunded => run_refunded_orders(interval, target, control, owner).await,
            Some(_) => run_lost_disputes(interval, target, control, owner).await,
            None => run_payment_deadlines(interval, target, control, owner).await,
        }));
    }
    Some(receipts)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipts = if input.len() <= 16384
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await
    } else {
        None
    };
    let receipts = receipts.unwrap_or_else(|| vec!["fixture refused".into()]);
    serde_json::to_writer(io::stdout().lock(), &receipts)?;
    io::stdout().lock().write_all(b"\n")
}
