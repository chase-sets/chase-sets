//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_pricing_market_estimate_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "market_estimate_runner_parity";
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
        || parsed.path() != "/market_estimate_runner_parity"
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
    let comment = format!("market-estimate-runner-parity:{marker}");
    let endpoints = || {
        Some(Endpoints {
            source: endpoint(
                &data,
                "source",
                "market_estimate_events",
                "market_estimate_source_reader",
                &comment,
            )?,
            target: endpoint(
                &data,
                "target",
                "market_estimate_native",
                "market_estimate_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "market_estimate_control",
                "market_estimate_lease_writer",
                &comment,
            )?,
        })
    };
    let owner = "market-estimate-native";
    let closer = data.get("closer");
    if let Some(interval) = closer.or_else(|| data.get("curves")) {
        let interval = i32::try_from(interval.as_i64()?).ok()?;
        let Endpoints {
            target, control, ..
        } = endpoints()?;
        let pass = if closer.is_some() {
            run_market_estimates(interval, target, control, owner).await
        } else {
            run_demand_curves(interval, target, control, owner).await
        };
        return Some(
            match pass {
                Ok(JobPass::Contended) => "contended".into(),
                Ok(JobPass::NotDue) => "not due".into(),
                Ok(JobPass::Ran { due, ran, acted }) => format!("ran {due} {ran} {acted}"),
                Err(Error::Identity) => "identity refused".into(),
                Err(Error::Lease) => "lease lost".into(),
                Err(Error::Database) => "database refused".into(),
                Err(Error::Drain) => "drain unconfirmed".into(),
                Err(_) => "closer refused".into(),
            },
        );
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
