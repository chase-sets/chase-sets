//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_easypost::{EasyPost, Mode, keep};
use chase_sets_fulfillment_carrier_event_retry_runner::postgres::label_voids::run_label_voids;
use chase_sets_fulfillment_postage_operation_runner::postgres::*;
use chase_sets_projection_runner::postgres::contexts;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "fulfillment_postage_operation_runner_parity";
const OWNER: &str = "postage-operation-native";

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
        || parsed.path() != "/fulfillment_postage_operation_runner_parity"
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
    let comment = format!("postage-operation-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "postage_operation_native",
        "postage_operation_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "postage_operation_control",
        "postage_operation_lease_writer",
        &comment,
    )?;
    // As the host does before its first pass. Without it the wallets cannot be reached.
    if data.get("settlement").is_some() {
        let logins = [
            (
                "postage_operation_settlement",
                "postage_operation_wallet_writer",
            ),
            (
                "postage_operation_payments",
                "postage_operation_payments_reader",
            ),
            (
                "postage_operation_identity",
                "postage_operation_identity_reader",
            ),
        ];
        let mut named = Vec::new();
        for (context, (schema, role)) in CHARGING.iter().zip(logins) {
            named.push((*context, endpoint(&data, context, schema, role, &comment)?));
        }
        if !contexts::keep(named) {
            return None;
        }
    }
    // The host names the account once, before its first pass. The stand-in is on this machine.
    let base = data.get("base")?.as_str()?;
    if !base.starts_with("http://127.0.0.1:")
        || !keep(EasyPost::new(
            data.get("key")?.as_str()?,
            Some(base),
            Mode::named(data.get("mode")?.as_str()?)?,
        )?)
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let pass = match data.get("job")?.as_str()? {
        "voids" => run_label_voids(interval, target, control, OWNER).await,
        "purchases" => run_label_purchases(interval, target, control, OWNER).await,
        "operations" => run_postage_operations(interval, target, control, OWNER).await,
        _ => return None,
    };
    Some(match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => {
                done.failed
                    .iter()
                    .fold(format!("ran {due} {ran} {acted}"), |receipt, failed| {
                        let code = failed.code.as_deref().unwrap_or("-");
                        format!("{receipt} {}:{code}", failed.item)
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
