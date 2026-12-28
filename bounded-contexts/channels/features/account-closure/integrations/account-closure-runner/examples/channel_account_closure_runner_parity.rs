//! Marked loopback fixture only. Never return connection fields, payloads or diagnostics.
use chase_sets_channel_account_closure_runner::postgres::*;
use chase_sets_channels_ebay::{closure::MARKETPLACE, disconnect::AUTH};
use chase_sets_projection_runner::postgres::{contexts, recover_fenced, retry_fenced, run_once};
use serde_json::Value;
use std::io::{self, Read, Write};
use url::Url;

const DB: &str = "channel_account_closure_runner_parity";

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
        || parsed.path() != "/channel_account_closure_runner_parity"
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
    let comment = format!("channel-account-closure-runner-parity:{marker}");
    let named = |key, schema, role| endpoint(&data, key, schema, role, &comment);
    let further = [
        (
            MARKETPLACE,
            named(
                "marketplace",
                "channel_account_closure_marketplace",
                "channel_account_closure_marketplace_writer",
            )?,
        ),
        (
            AUTH,
            named(
                "auth",
                "channel_account_closure_auth",
                "channel_account_closure_auth_writer",
            )?,
        ),
    ];
    if !contexts::keep(further) {
        return None;
    }
    let endpoints = Endpoints {
        source: named(
            "source",
            "channel_account_closure_events",
            "channel_account_closure_source_reader",
        )?,
        target: named(
            "target",
            "channel_account_closure_native",
            "channel_account_closure_target_writer",
        )?,
        control: named(
            "control",
            "channel_account_closure_control",
            "channel_account_closure_lease_writer",
        )?,
    };
    // Small steps, so that a few rows are more than one closure deletes.
    let closure = AccountClosure {
        batch_rows: data.get("batchRows")?.as_i64()?,
        batches: u32::try_from(data.get("batches")?.as_u64()?).ok()?,
    };
    let owner = "channel-account-closure-native";
    if let Some(stream) = data.get("retry").and_then(Value::as_str) {
        let receipt = match retry_fenced(closure, endpoints, owner, stream).await {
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
        let receipt = match recover_fenced(closure, endpoints, owner, request).await {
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
    Some(match run_once(closure, endpoints, owner).await {
        Ok(Receipt::Contended) => "contended".into(),
        Ok(Receipt::Applied {
            checkpoint,
            processed,
        }) => format!("applied {checkpoint} {processed}"),
        Err(Error::Generation) => "generation refused".into(),
        Err(Error::Lease) => "lease lost".into(),
        Err(Error::Identity) => "identity refused".into(),
        Err(Error::Source) => "source refused".into(),
        // A closure that waits, or has more to delete.
        Err(Error::Database) => "waits".into(),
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
