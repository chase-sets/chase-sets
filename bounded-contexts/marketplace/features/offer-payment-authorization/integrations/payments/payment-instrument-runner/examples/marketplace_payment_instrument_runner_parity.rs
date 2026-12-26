//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_marketplace_payment_instrument_runner::{Group, postgres::*};
use chase_sets_projection_runner::postgres::append::commit_wakes;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "marketplace_payment_instrument_runner_parity";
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
        || parsed.path() != "/marketplace_payment_instrument_runner_parity"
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
    let comment = format!("marketplace-payment-instrument-runner-parity:{marker}");
    let group = match data.get("group")?.as_str()? {
        "mirror" => Group::Mirror,
        "check" => Group::Check,
        _ => return None,
    };
    let endpoints = || {
        Some(Endpoints {
            source: match group {
                Group::Mirror => endpoint(
                    &data,
                    "payments",
                    "payment_instrument_payments_events",
                    "payment_instrument_payments_reader",
                    &comment,
                )?,
                // The check reads the store it writes to, with a login that
                // can only read it.
                Group::Check => endpoint(
                    &data,
                    "marketplace",
                    "payment_instrument_native",
                    "payment_instrument_marketplace_reader",
                    &comment,
                )?,
            },
            target: endpoint(
                &data,
                "target",
                "payment_instrument_native",
                "payment_instrument_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "payment_instrument_control",
                "payment_instrument_lease_writer",
                &comment,
            )?,
        })
    };
    let owner = if data.get("second").and_then(Value::as_bool) == Some(true) {
        "marketplace-payment-instrument-second"
    } else {
        "marketplace-payment-instrument-native"
    };
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["marketplace".into()])
    {
        return None;
    }
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let receipt = match retry_fenced(group, endpoints()?, owner, stream).await {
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
        let receipt = match recover_fenced(group, endpoints()?, owner, request).await {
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
    Some(match run_once(group, endpoints()?, owner).await {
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
