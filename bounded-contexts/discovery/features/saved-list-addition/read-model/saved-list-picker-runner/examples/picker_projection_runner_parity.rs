//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_saved_list_picker_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "picker_runner_parity";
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
        || parsed.path() != "/picker_runner_parity"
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
async fn probe(data: Value) -> Option<&'static str> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("picker-runner-parity:{marker}");
    let endpoints = || {
        Some(Endpoints {
            collections: endpoint(
                &data,
                "collections",
                "picker_events",
                "picker_source_reader",
                &comment,
            )?,
            discovery: endpoint(
                &data,
                "discovery",
                "picker_native",
                "picker_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "picker_control",
                "picker_lease_writer",
                &comment,
            )?,
        })
    };
    let step = data.get("step").and_then(Value::as_str).unwrap_or("run");
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        return Some(
            match retry_fenced(endpoints()?, "picker-native", stream).await {
                Ok(None) => "contended",
                Ok(Some(Retried { retry, .. })) => match retry.state {
                    BlockedStreamRetryState::Resolved => "resolved",
                    BlockedStreamRetryState::AlreadyResolved => "already resolved",
                    BlockedStreamRetryState::StillBlocked(_) => "still blocked",
                },
                Err(_) => "retry refused",
            },
        );
    }
    let request = match step {
        "recover" => Some(Request::Recover),
        "rebuild" => Some(Request::Rebuild),
        _ => None,
    };
    if let Some(request) = request {
        return Some(
            match recover_fenced(endpoints()?, "picker-native", request).await {
                Ok(None) => "contended",
                Ok(Some(Recovered {
                    step: Recovery::Current,
                    ..
                })) => "current",
                Ok(Some(Recovered {
                    step: Recovery::Reset,
                    ..
                })) => "reset",
                Ok(Some(Recovered {
                    step: Recovery::Replayed { .. },
                    ..
                })) => "replayed",
                Ok(Some(Recovered {
                    step: Recovery::Completed { .. },
                    ..
                })) => "completed",
                Err(_) => "recovery refused",
            },
        );
    }
    Some(match run_once(endpoints()?, "picker-native").await {
        Ok(Receipt::Contended) => "contended",
        Ok(Receipt::Applied {
            checkpoint,
            processed,
        }) if Some(checkpoint) == data["checkpoint"].as_i64()
            && Some(processed) == data["processed"].as_u64() =>
        {
            "matched"
        }
        Ok(_) => "mismatch",
        Err(Error::Generation) => "generation refused",
        Err(Error::Lease) => "lease lost",
        Err(Error::Identity) => "identity refused",
        Err(Error::Database) => "page refused",
        Err(Error::Cursor) => "cursor refused",
        Err(Error::Drain) => "drain unconfirmed",
        Err(_) => "pass refused",
    })
}
#[tokio::main(flavor = "current_thread")]
async fn main() -> io::Result<()> {
    let mut input = Vec::new();
    io::stdin().take(16385).read_to_end(&mut input)?;
    let receipt = if input.len() <= 16384
        && let Ok(v) = serde_json::from_slice(&input)
    {
        probe(v).await.unwrap_or("fixture refused")
    } else {
        "fixture refused"
    };
    serde_json::to_writer(io::stdout().lock(), receipt)?;
    io::stdout().lock().write_all(b"\n")
}
