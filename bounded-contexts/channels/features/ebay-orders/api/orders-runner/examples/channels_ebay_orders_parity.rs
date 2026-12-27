//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channels_ebay::{Custody, Ebay, Environment, Keyring};
use chase_sets_channels_ebay_orders_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "channels_ebay_orders_parity";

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
        || parsed.path() != "/channels_ebay_orders_parity"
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

/// What the host names once, before its first pass. eBay's stand-in is on this machine.
fn custody(data: &Value) -> Option<Custody> {
    let text = |key: &str| data.get(key).and_then(Value::as_str);
    let ebay = match text("secret") {
        None => None,
        Some(secret) => {
            let id = text("client");
            let ebay = Ebay::read(
                Environment::Sandbox,
                id,
                Some(secret),
                text("ruName"),
                false,
            );
            Some(ebay.ok()??.at(text("base")?)?)
        }
    };
    let keyring = Keyring::read(text("keyring")).ok()?;
    Some(Custody { ebay, keyring })
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("channels-ebay-orders-parity:{marker}");
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["channels".into(), "inventory".into()])
    {
        return None;
    }
    let target = endpoint(
        &data,
        "target",
        "ebay_orders_native",
        "ebay_orders_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "ebay_orders_control",
        "ebay_orders_lease_writer",
        &comment,
    )?;
    // The host names these once, before its first pass.
    let inventory = endpoint(
        &data,
        "inventory",
        "ebay_orders_native_inventory",
        "ebay_orders_inventory_writer",
        &comment,
    )?;
    let marketplace = endpoint(
        &data,
        "marketplace",
        "ebay_orders_marketplace",
        "ebay_orders_terminal_writer",
        &comment,
    )?;
    let named = FURTHER.iter().copied().zip([inventory, marketplace]);
    if !contexts::keep(named) || !chase_sets_channels_ebay::keep(custody(&data)?) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    Some(match run_orders(interval, target, control, owner).await {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::State) => "item stalled".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Unsettled) => "stock reserved".into(),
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
