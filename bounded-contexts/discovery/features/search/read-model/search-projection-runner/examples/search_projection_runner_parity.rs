//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_discovery_search_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "search_runner_parity";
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
        || !matches!(parsed.port(),Some(p) if p>0 && p!=5432)
        || parsed.path() != "/search_runner_parity"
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
    let comment = format!("search-runner-parity:{marker}");
    // The target may sit in public, where a deployed Discovery database keeps
    // it beside the reader views a reset rebinds. No other schema is accepted.
    let target = match data.get("target_schema") {
        None => "search_native",
        Some(Value::String(s)) if s == "public" => "public",
        Some(_) => return None,
    };
    let ep = Endpoints {
        catalog: endpoint(
            &data,
            "catalog",
            "search_events",
            "search_source_reader",
            &comment,
        )?,
        discovery: endpoint(
            &data,
            "discovery",
            target,
            "search_target_writer",
            &comment,
        )?,
        control: endpoint(
            &data,
            "control",
            "search_control",
            "search_lease_writer",
            &comment,
        )?,
    };
    let aliases = data.get("aliases")?.as_bool()?;
    let refusal = |error| match error {
        Error::Generation => "generation refused",
        Error::Lease => "lease lost",
        Error::Identity => "identity refused",
        Error::Database => "page refused",
        Error::Cursor => "cursor refused",
        Error::Handler => "handler refused",
        Error::Drain => "drain unconfirmed",
        _ => "pass refused",
    };
    // An operator's retry of one blocked stream: its outcome and counts.
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        return Some(
            match retry_fenced(ep, "native-search-recovery", aliases, stream).await {
                Ok(None) => "contended".into(),
                Ok(Some(Retried { retry, .. })) => {
                    let state = match retry.state {
                        BlockedStreamRetryState::Resolved => "resolved",
                        BlockedStreamRetryState::AlreadyResolved => "already-resolved",
                        BlockedStreamRetryState::StillBlocked(reason) => match reason {
                            StillBlocked::Transient => "transient",
                            StillBlocked::Poison => "poison",
                            StillBlocked::Deferred => "deferred",
                            StillBlocked::CascadeIncomplete => "cascade",
                            StillBlocked::Deadline => "deadline",
                        },
                    };
                    format!("{state} {} {}", retry.inspected, retry.applied)
                }
                Err(error) => refusal(error).into(),
            },
        );
    }
    // One leased step of the group's native reset and replay, by its step name;
    // `rebuild` asks for an operator's rebuild instead.
    if data.get("recover").and_then(Value::as_bool) == Some(true) {
        let request = if data.get("rebuild").and_then(Value::as_bool) == Some(true) {
            RecoveryRequest::Rebuild
        } else {
            RecoveryRequest::Recover
        };
        return Some(
            match recover_fenced(ep, "native-search-recovery", aliases, request).await {
                Ok(None) => "contended",
                Ok(Some(Recovered { step, .. })) => match step {
                    Recovery::Current => "current",
                    Recovery::Reset => "reset",
                    Recovery::Replayed { .. } => "replayed",
                    Recovery::Completed { .. } => "completed",
                },
                Err(error) => refusal(error),
            }
            .into(),
        );
    }
    Some(
        match run_once(ep, "search-native", aliases).await {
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
            Err(error) => refusal(error),
        }
        .into(),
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
