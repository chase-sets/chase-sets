//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channels_ebay::{Custody, Ebay, Environment, Keyring, keep};
use chase_sets_channels_ebay_setup_check_runner::postgres::*;
use serde_json::Value;
use std::{
    io::{self, Read, Write},
    time::Duration,
};
use url::Url;

const DB: &str = "channels_ebay_setup_check_runner_parity";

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
        || parsed.path() != "/channels_ebay_setup_check_runner_parity"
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
    let comment = format!("ebay-setup-check-runner-parity:{marker}");
    let target = endpoint(
        &data,
        "target",
        "ebay_setup_check_native",
        "ebay_setup_check_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "ebay_setup_check_control",
        "ebay_setup_check_lease_writer",
        &comment,
    )?;
    if !keep(custody(&data)?) {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    // A worker's later passes begin where its last one stopped.
    let passes = data.get("passes").map_or(Some(1), Value::as_u64)?;
    let mut said = Vec::new();
    for pass in 0..passes {
        if pass > 0 {
            tokio::time::sleep(Duration::from_millis(interval.unsigned_abs().into())).await;
        }
        let ran = run_setup_check(interval, target, control, owner).await;
        said.push(told(ran));
    }
    Some(said.join(", "))
}

fn told(pass: Result<Done, Error>) -> String {
    match pass {
        Ok(done) => match done.pass {
            JobPass::Contended => "contended".into(),
            JobPass::NotDue => "not due".into(),
            JobPass::Ran { due, ran, acted } => match done.failed.len() {
                0 => format!("ran {due} {ran} {acted}"),
                failed => format!("ran {due} {ran} {acted} with {failed} refused"),
            },
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Handler) => "item refused".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    }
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
