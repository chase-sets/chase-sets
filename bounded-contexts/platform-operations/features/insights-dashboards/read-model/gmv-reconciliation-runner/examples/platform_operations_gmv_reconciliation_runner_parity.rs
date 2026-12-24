//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_platform_operations_gmv_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts::keep;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "platform_operations_gmv_reconciliation_runner_parity";
const OWNER: &str = "gmv-reconciliation-native";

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
        || parsed.path() != "/platform_operations_gmv_reconciliation_runner_parity"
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
    let comment = format!("gmv-reconciliation-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "gmv_reconciliation_native",
        "gmv_reconciliation_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "gmv_reconciliation_control",
        "gmv_reconciliation_lease_writer",
        &comment,
    )?;
    // The host names these once, before its first pass.
    let further =
        |context, schema, role| Some((context, endpoint(&data, context, schema, role, &comment)?));
    let contexts = [
        further(
            "pricing",
            "gmv_reconciliation_pricing",
            "gmv_reconciliation_pricing_reader",
        )?,
        further(
            "settlement",
            "gmv_reconciliation_settlement",
            "gmv_reconciliation_settlement_reader",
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
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let pass = run_gmv_reconciliation(interval, target, control, OWNER).await;
    Some(match pass {
        Ok(JobPass::Contended) => "contended".into(),
        Ok(JobPass::NotDue) => "not due".into(),
        Ok(JobPass::Ran { due, ran, acted }) => format!("ran {due} {ran} {acted}"),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::Source) => "source refused".into(),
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
