//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_feed_row_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "feed_row_runner_parity";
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
        || parsed.path() != "/feed_row_runner_parity"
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

fn refusal(error: Error) -> &'static str {
    match error {
        Error::Generation => "generation refused",
        Error::Lease => "lease lost",
        Error::Identity => "identity refused",
        Error::Database => "page refused",
        Error::Cursor => "cursor refused",
        Error::Handler => "handler refused",
        Error::Drain => "drain unconfirmed",
        _ => "pass refused",
    }
}

async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("feed-row-runner-parity:{marker}");
    let endpoints = || {
        Some(Endpoints {
            catalog: endpoint(
                &data,
                "catalog",
                "feed_events",
                "feed_source_reader",
                &comment,
            )?,
            discovery: endpoint(
                &data,
                "discovery",
                "feed_native",
                "feed_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "feed_control",
                "feed_lease_writer",
                &comment,
            )?,
        })
    };
    let indexing = data.get("indexing")?.as_bool()?;
    const OWNER: &str = "feed-row-native";
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let receipt = match retry_fenced(endpoints()?, OWNER, indexing, stream).await {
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
    let request = match data.get("step").and_then(Value::as_str).unwrap_or("run") {
        "recover" => Some(Request::Recover),
        "rebuild" => Some(Request::Rebuild),
        _ => None,
    };
    if let Some(request) = request {
        let receipt = match recover_fenced(endpoints()?, OWNER, indexing, request).await {
            Ok(None) => "contended",
            Ok(Some(Recovered { step, .. })) => match step {
                Recovery::Current => "current",
                Recovery::Reset => "reset",
                Recovery::Replayed { .. } => "replayed",
                Recovery::Completed { .. } => "completed",
            },
            Err(_) => "recovery refused",
        };
        return Some(receipt.into());
    }
    let expected = (data["checkpoint"].as_i64(), data["processed"].as_u64());
    Some(match run_once(endpoints()?, OWNER, indexing).await {
        Ok(Receipt::Contended) => "contended".into(),
        // Counts only, for a pass whose receipt the caller does not predict.
        Ok(Receipt::Applied {
            checkpoint,
            processed,
        }) if expected == (None, None) => format!("applied {checkpoint} {processed}"),
        Ok(Receipt::Applied {
            checkpoint,
            processed,
        }) if expected == (Some(checkpoint), Some(processed)) => "matched".into(),
        Ok(_) => "mismatch".into(),
        Err(error) => refusal(error).into(),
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
