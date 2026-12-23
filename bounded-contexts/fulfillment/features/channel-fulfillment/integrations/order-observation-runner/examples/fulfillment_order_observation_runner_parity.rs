//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_fulfillment_order_observation_runner::postgres::*;
use chase_sets_projection_runner::postgres::{append::commit_wakes, contexts::keep};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "fulfillment_order_observation_runner_parity";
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
        || parsed.path() != "/fulfillment_order_observation_runner_parity"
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
    let comment = format!("fulfillment-order-observation-runner-parity:{marker}");
    let endpoints = || {
        Some(Endpoints {
            source: endpoint(
                &data,
                "source",
                "fulfillment_order_observation_events",
                "fulfillment_order_observation_source_reader",
                &comment,
            )?,
            target: endpoint(
                &data,
                "target",
                "fulfillment_order_observation_native",
                "fulfillment_order_observation_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "fulfillment_order_observation_control",
                "fulfillment_order_observation_lease_writer",
                &comment,
            )?,
        })
    };
    let owner = "fulfillment-order-observation-native";
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["fulfillment".into()])
    {
        return None;
    }
    // The host names these once, before its first pass.
    if data.get("ordering").is_some() {
        let further = |context, schema, role| {
            Some((context, endpoint(&data, context, schema, role, &comment)?))
        };
        let contexts = [
            further(
                "ordering",
                "fulfillment_order_observation_ordering",
                "fulfillment_order_observation_ordering_reader",
            )?,
            further(
                "catalog",
                "fulfillment_order_observation_catalog",
                "fulfillment_order_observation_catalog_reader",
            )?,
            further(
                "inventory",
                "fulfillment_order_observation_inventory",
                "fulfillment_order_observation_inventory_reader",
            )?,
        ];
        if !keep(contexts) {
            return None;
        }
    }
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let receipt = match retry_fenced(endpoints()?, owner, stream).await {
            Ok(None) => "contended",
            Ok(Some(Retried { retry, .. })) => match retry.state {
                BlockedStreamRetryState::Resolved => "resolved",
                BlockedStreamRetryState::AlreadyResolved => "already resolved",
                BlockedStreamRetryState::StillBlocked(_) => "still blocked",
            },
            Err(_) => "retry refused",
        };
        return Some(receipt.into());
    }
    let request = match data.get("step").and_then(Value::as_str) {
        Some("recover") => Some(Request::Recover),
        Some("rebuild") => Some(Request::Rebuild),
        _ => None,
    };
    if let Some(request) = request {
        let receipt = match recover_fenced(endpoints()?, owner, request).await {
            Ok(None) => "contended",
            Ok(Some(Recovered { step, .. })) => match step {
                Recovery::Current => "current",
                Recovery::Reset => "reset",
                Recovery::Replayed { .. } => "replayed",
                Recovery::Completed { .. } => "completed",
            },
            Err(Error::State) => "recovery stalled",
            Err(Error::Database) => "recovery database error",
            Err(_) => "recovery refused",
        };
        return Some(receipt.into());
    }
    Some(match run_once(endpoints()?, owner).await {
        Ok(Receipt::Contended) => "contended".into(),
        Ok(Receipt::Applied {
            checkpoint,
            processed,
        }) => format!("applied {checkpoint} {processed}"),
        Err(Error::Generation) => "generation refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Source) => "source refused".into(),
        Err(Error::Database) => "page refused".into(),
        Err(Error::Cursor) => "cursor refused".into(),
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
