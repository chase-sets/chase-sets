//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_marketplace_unlisted_stock_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "marketplace_unlisted_stock_runner_parity";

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
        || parsed.path() != "/marketplace_unlisted_stock_runner_parity"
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

/// What a pass counted, and the code of each failure after the id it names.
fn told(done: Result<Done, Error>) -> String {
    let done = match done {
        Ok(done) => done,
        Err(Error::Identity) => return "identity refused".into(),
        Err(Error::Lease) => return "lease lost".into(),
        Err(Error::Drain) => return "drain unconfirmed".into(),
        Err(Error::Database) => return "database refused".into(),
        Err(_) => return "pass refused".into(),
    };
    let pass = match done.pass {
        JobPass::Contended => "contended".into(),
        JobPass::NotDue => "not due".into(),
        JobPass::Ran { due, ran, acted } => format!("ran {due} {ran} {acted}"),
    };
    let failed = done.failed.iter();
    let failed = failed.map(|own| format!("{}={}", own.item, own.code.as_deref().unwrap_or("?")));
    std::iter::once(pass)
        .chain(failed)
        .collect::<Vec<_>>()
        .join(" ")
}

async fn probe(data: Value) -> Option<Vec<String>> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("marketplace-unlisted-stock-runner-parity:{marker}");
    let of = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let target = of(
        "target",
        "unlisted_stock_native",
        "unlisted_stock_target_writer",
    )?;
    let control = of(
        "control",
        "unlisted_stock_control",
        "unlisted_stock_lease_writer",
    )?;
    let mut further = Vec::new();
    for (context, (key, schema, role)) in FURTHER.iter().zip([
        (
            "pricing",
            "unlisted_stock_pricing",
            "unlisted_stock_price_reader",
        ),
        (
            "terms",
            "unlisted_stock_terms",
            "unlisted_stock_terms_reader",
        ),
        (
            "inventory",
            "unlisted_stock_inventory",
            "unlisted_stock_name_reader",
        ),
        (
            "identity",
            "unlisted_stock_identity",
            "unlisted_stock_seller_reader",
        ),
        (
            "channels",
            "unlisted_stock_channels",
            "unlisted_stock_origin_reader",
        ),
    ]) {
        further.push((*context, of(key, schema, role)?));
    }
    if !contexts::keep(further) || !commit_wakes(vec!["marketplace".into()]) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let mut receipts = Vec::new();
    for _ in 0..data.get("passes")?.as_u64()? {
        receipts.push(told(
            run_unlisted_stock(interval, target, control, owner).await,
        ));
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
