//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channels_tcgplayer_order_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts::keep};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "channels_tcgplayer_orders_parity";
const OWNER: &str = "channels-tcgplayer-orders-native";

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
        || parsed.path() != "/channels_tcgplayer_orders_parity"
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
    let comment = format!("channels-tcgplayer-orders-parity:{marker}");
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["channels".into(), "inventory".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let target = endpoint(
        &data,
        "target",
        "tcgplayer_orders_native",
        "tcgplayer_orders_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "tcgplayer_orders_control",
        "tcgplayer_orders_lease_writer",
        &comment,
    )?;
    // The host names these once, before its first pass.
    let inventory = endpoint(
        &data,
        "inventory",
        "tcgplayer_orders_native_inventory",
        "tcgplayer_orders_inventory_writer",
        &comment,
    )?;
    let marketplace = endpoint(
        &data,
        "marketplace",
        "tcgplayer_orders_marketplace",
        "tcgplayer_orders_terminal_writer",
        &comment,
    )?;
    let named = FURTHER.iter().copied().zip([inventory, marketplace]);
    if !keep(named) {
        return None;
    }
    Some(
        match run_tcgplayer_orders(interval, target, control, OWNER).await {
            Ok(Done { pass, failed, .. }) => match pass {
                JobPass::Contended => "contended".into(),
                JobPass::NotDue => "not due".into(),
                JobPass::Ran { due, ran, acted } => {
                    let mut receipt = format!("ran {due} {ran} {acted}");
                    if let [Failed { item, code }, more @ ..] = &failed[..] {
                        receipt += &format!(", {item}={}", code.as_deref()?);
                        if !more.is_empty() {
                            receipt += &format!(" and {} more", more.len());
                        }
                    }
                    receipt
                }
            },
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Handler) => "item refused".into(),
            Err(Error::State) => "item stalled".into(),
            Err(Error::Database) => "database refused".into(),
            Err(Error::Unsettled) => "stock reserved".into(),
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
