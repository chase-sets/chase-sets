//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_marketplace_listing_quantity_runner::postgres::*;
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "marketplace_listing_quantity_runner_parity";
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
        || parsed.path() != "/marketplace_listing_quantity_runner_parity"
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
fn counts(members: &[MemberPass]) -> String {
    members
        .iter()
        .map(|m| format!(" {}:{}:{}", m.checkpoint, m.processed, m.blocked))
        .collect()
}
/// The channel sales' reaction, which reads Inventory alone.
async fn sales(data: &Value, endpoints: Endpoints<'_>, owner: &str) -> Option<String> {
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let receipt = match retry_fenced(endpoints, owner, stream).await {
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
        let receipt = match recover_fenced(endpoints, owner, request).await {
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
    Some(match run_fenced(endpoints, owner).await {
        Ok(None) => "contended".into(),
        Ok(Some(Applied {
            checkpoint,
            processed,
            ..
        })) => format!("applied {checkpoint} {processed}"),
        Err(Error::Database) => "page refused".into(),
        Err(Error::Waiting) => "waiting".into(),
        Err(_) => "pass refused".into(),
    })
}
async fn probe(data: Value) -> Option<String> {
    let marker = data.get("marker")?.as_str()?;
    if marker.len() != 64 || !marker.bytes().all(|v| v.is_ascii_hexdigit()) {
        return None;
    }
    let comment = format!("marketplace-listing-quantity-runner-parity:{marker}");
    // Each member reads its own source schema through its own role.
    let ordering = endpoint(
        &data,
        "ordering",
        "listing_quantity_order_events",
        "listing_quantity_order_reader",
        &comment,
    )?;
    let inventory = endpoint(
        &data,
        "inventory",
        "listing_quantity_stock_events",
        "listing_quantity_stock_reader",
        &comment,
    )?;
    let target = endpoint(
        &data,
        "target",
        "listing_quantity_native",
        "listing_quantity_target_writer",
        &comment,
    )?;
    let control = endpoint(
        &data,
        "control",
        "listing_quantity_control",
        "listing_quantity_lease_writer",
        &comment,
    )?;
    let owner = "listing-quantity-native";
    if data.get("sales").and_then(Value::as_bool) == Some(true) {
        let endpoints = Endpoints {
            source: inventory,
            target,
            control,
        };
        return sales(&data, endpoints, owner).await;
    }
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let checkpoint = data.get("checkpoint")?.as_str()?;
        let receipt = match retry_group_fenced(
            ordering, inventory, target, control, owner, checkpoint, stream,
        )
        .await
        {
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
        return Some(
            match recover_group_fenced(ordering, inventory, target, control, owner, request).await {
                Ok(None) => "contended".into(),
                Ok(Some(GroupRecovered { step, .. })) => match step {
                    GroupRecovery::Current => "current".into(),
                    GroupRecovery::Reset => "reset".into(),
                    GroupRecovery::Replayed { members } => format!("replayed{}", counts(&members)),
                    GroupRecovery::Completed { members } => {
                        format!("completed{}", counts(&members))
                    }
                },
                Err(Error::State) => "recovery stalled".into(),
                Err(Error::Identity) => "recovery identity refused".into(),
                Err(Error::Database) => "recovery database error".into(),
                Err(Error::Generation) => "recovery generation refused".into(),
                Err(_) => "recovery refused".into(),
            },
        );
    }
    Some(
        match run_group_fenced(ordering, inventory, target, control, owner).await {
            Ok(None) => "contended".into(),
            Ok(Some(GroupApplied { members, waits, .. })) => {
                let ended = if waits { "waiting" } else { "applied" };
                format!("{ended}{}", counts(&members))
            }
            Err(Error::Generation) => "generation refused".into(),
            Err(Error::Lease) => "lease lost".into(),
            Err(Error::Identity) => "identity refused".into(),
            Err(Error::Source) => "source refused".into(),
            Err(Error::Database) => "page refused".into(),
            Err(Error::Cursor) => "cursor refused".into(),
            Err(Error::Drain) => "drain unconfirmed".into(),
            Err(_) => "pass refused".into(),
        },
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
