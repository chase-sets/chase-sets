//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_ordering_api::interrupted::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "ordering_interrupted_order_runner_parity";

fn endpoint<'a>(
    data: &'a Value,
    key: &str,
    schema: &'a str,
    role: &'a str,
    comment: &'a str,
) -> Option<Endpoint<'a>> {
    let login = data.get(key)?.as_str()?;
    let parsed = Url::parse(login).ok()?;
    if parsed.host_str() != Some("localhost")
        || !matches!(parsed.port(), Some(port) if port > 0 && port != 5432)
        || parsed.path() != "/ordering_interrupted_order_runner_parity"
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
                    .fold(format!("ran {due} {ran} {acted}"), |said, failed| {
                        let code = failed.code.as_deref().unwrap_or("-");
                        format!("{said} {}={code}", failed.item)
                    })
            }
        },
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Database) => "database refused".into(),
        Err(Error::Drain) => "drain unconfirmed".into(),
        Err(_) => "pass refused".into(),
    }
}

async fn probe(data: Value) -> Option<Vec<String>> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("interrupted-order-runner-parity:{marker}");
    let of = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let (schema, role) = (
        "interrupted_order_native",
        "interrupted_order_target_writer",
    );
    let target = of("target", schema, role)?;
    let (schema, role) = (
        "interrupted_order_control",
        "interrupted_order_lease_writer",
    );
    let control = of("control", schema, role)?;
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    let owner = data.get("owner")?.as_str()?;
    let mut receipts = Vec::new();
    for _ in 0..data.get("passes")?.as_u64()? {
        receipts.push(told(
            run_interrupted_orders(interval, target, control, owner).await,
        ));
    }
    Some(receipts)
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipts = if input.len() <= 16384
        && let Ok(data) = serde_json::from_slice(&input)
    {
        probe(data).await
    } else {
        None
    };
    let receipts = receipts.unwrap_or_else(|| vec!["fixture refused".into()]);
    serde_json::to_writer(io::stdout().lock(), &receipts)?;
    io::stdout().lock().write_all(b"\n")
}
