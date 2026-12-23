//! Both source runners' passes. Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_fulfillment_fraud_source_runner::postgres::{self as fraud, *};
use chase_sets_fulfillment_order_source_runner::postgres as orders;
use chase_sets_projection_runner::postgres::append::commit_wakes;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "fulfillment_source_runners_parity";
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
        || parsed.path() != "/fulfillment_source_runners_parity"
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
    let comment = format!("fulfillment-source-runners-parity:{marker}");
    let endpoints = || {
        Some(Endpoints {
            source: endpoint(
                &data,
                "source",
                "fulfillment_sources_events",
                "fulfillment_sources_source_reader",
                &comment,
            )?,
            target: endpoint(
                &data,
                "target",
                "fulfillment_sources_native",
                "fulfillment_sources_target_writer",
                &comment,
            )?,
            control: endpoint(
                &data,
                "control",
                "fulfillment_sources_control",
                "fulfillment_sources_lease_writer",
                &comment,
            )?,
        })
    };
    let group = data.get("group")?.as_str()?;
    if !["orders", "fraud"].contains(&group) {
        return None;
    }
    let of_orders = group == "orders";
    let owner = "fulfillment-sources-native";
    if data.get("wakes").and_then(Value::as_bool) == Some(true)
        && !commit_wakes(vec!["fulfillment".into()])
    {
        return None;
    }
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let retried = if of_orders {
            orders::retry_fenced(endpoints()?, owner, stream).await
        } else {
            fraud::retry_fenced(endpoints()?, owner, stream).await
        };
        let receipt = match retried {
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
        let recovered = if of_orders {
            orders::recover_fenced(endpoints()?, owner, request).await
        } else {
            fraud::recover_fenced(endpoints()?, owner, request).await
        };
        let receipt = match recovered {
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
    let applied = if of_orders {
        orders::run_once(endpoints()?, owner).await
    } else {
        fraud::run_once(endpoints()?, owner).await
    };
    Some(match applied {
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
