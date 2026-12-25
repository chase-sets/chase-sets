//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channels_observation_retry_runner::postgres::due::*;
use chase_sets_channels_observation_retry_runner::postgres::{Endpoint, Error};
use chase_sets_projection_runner::postgres::append::commit_wakes;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "channels_order_observations_parity";
const OWNER: &str = "channels-order-observations-native";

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
        || parsed.path() != "/channels_order_observations_parity"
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
    let comment = format!("channels-order-observations-parity:{marker}");
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["channels".into()])
    {
        return None;
    }
    let interval = i32::try_from(data.get("interval")?.as_i64()?).ok()?;
    // The process keeps its place in the round, so one may run several passes.
    let passes = data.get("passes").and_then(Value::as_u64).unwrap_or(1);
    let mut receipts = Vec::new();
    for _ in 0..passes.min(8) {
        // Each pass has endpoints of its own.
        let target = endpoint(
            &data,
            "target",
            "order_observations_native",
            "order_observations_target_writer",
            &comment,
        )?;
        let control = endpoint(
            &data,
            "control",
            "order_observations_control",
            "order_observations_lease_writer",
            &comment,
        )?;
        receipts.push(
            match run_order_observations(interval, target, control, OWNER).await {
                Ok(JobPass::Contended) => "contended".into(),
                Ok(JobPass::NotDue) => "not due".into(),
                Ok(JobPass::Ran { due, ran, acted }) => format!("ran {due} {ran} {acted}"),
                Err(Error::Identity) => "identity refused".into(),
                Err(Error::Lease) => "lease lost".into(),
                Err(Error::Handler) => "item refused".into(),
                Err(Error::State) => "item stalled".into(),
                Err(Error::Database) => "database refused".into(),
                Err(Error::Drain) => "drain unconfirmed".into(),
                Err(_) => "pass refused".into(),
            },
        );
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    Some(receipts.join(", "))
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
