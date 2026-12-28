//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts::keep};
use chase_sets_settlement_wallet_sweeps_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "settlement_wallet_sweeps_runner_parity";
const OWNER: &str = "settlement-wallet-sweeps-native";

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
        || parsed.path() != "/settlement_wallet_sweeps_runner_parity"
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
    let comment = format!("settlement-wallet-sweeps-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "wallet_sweeps_native",
        "wallet_sweeps_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "wallet_sweeps_control",
        "wallet_sweeps_lease_writer",
        &comment,
    )?;
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["settlement".into()])
    {
        return None;
    }
    // The host names these once, before its first pass.
    let further =
        |context, schema, role| Some((context, endpoint(&data, context, schema, role, &comment)?));
    let contexts = [
        further(
            "payments",
            "wallet_sweeps_payments",
            "wallet_sweeps_payments_reader",
        )?,
        further(
            "platform-operations",
            "wallet_sweeps_operations",
            "wallet_sweeps_operations_reader",
        )?,
    ];
    if !contexts
        .iter()
        .map(|(context, _)| *context)
        .eq(FURTHER.iter().copied())
        || !keep(contexts)
    {
        return None;
    }
    let job = data.get("job")?.as_str()?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let passes = data.get("passes").map_or(Some(1), Value::as_u64)?;
    let mut receipts = Vec::new();
    for _ in 0..passes {
        receipts.push(pass(job, interval, target, control).await?);
    }
    Some(receipts.join(", "))
}

async fn pass(
    job: &str,
    interval: i32,
    target: Endpoint<'_>,
    control: Endpoint<'_>,
) -> Option<String> {
    let done = match job {
        "holds" => run_spend_holds(interval, target, control, OWNER)
            .await
            .map(Done::from),
        "funds" => run_seller_funds(interval, target, control, OWNER).await,
        "links" => run_account_linkage(interval, target, control, OWNER)
            .await
            .map(Done::from),
        _ => return None,
    };
    let named = |done: &Done| -> String {
        let failed = done.failed.iter();
        failed
            .map(|f| format!(" {}={}", f.item, f.code.as_deref().unwrap_or("none")))
            .collect()
    };
    Some(match done {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}{}", named(&done)),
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
